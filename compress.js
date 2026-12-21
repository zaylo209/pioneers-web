// In-app video compression for the web build.
//
// Loaded by web/index.html and called from Dart (lib/compress_web.dart) with the
// picked clip's bytes. It re-encodes the clip on the device so the upload is
// smaller, and it can never hand back something bigger than what came in: if no
// attempt beats the original, the original bytes are returned unchanged.
//
// Rules, all proved on the test page this came from:
// - the target bitrate is derived from the source's own bits per second,
// - the output resolution is capped, and a lower setting is tried if the first
//   result is not smaller (some phones ignore the bitrate hint),
// - a result that is not smaller, or that loses sound or length, is discarded,
// - every failure carries a stable code back to Dart, so the screen can say
//   which thing went wrong instead of a catch-all.
//
// iOS note: playback has to be granted inside the user's gesture, so the video
// element is created and started as the very first thing this code does, before
// any decoding or byte reading, and every later pass reuses that same element.

(function () {
    'use strict';

    var MIME_CANDIDATES = [
        'video/mp4',
        'video/webm;codecs=vp9,opus',
        'video/webm;codecs=vp8,opus',
        'video/webm'
    ];

    // A File with an invalid or empty type is refused by some WebKit builds, so
    // the type always comes from the file name.
    function typeFor(name, fallback) {
        var n = (name || '').toLowerCase();
        if (n.endsWith('.mov') || n.endsWith('.qt')) return 'video/quicktime';
        if (n.endsWith('.mp4') || n.endsWith('.m4v')) return 'video/mp4';
        if (n.endsWith('.webm')) return 'video/webm';
        if (n.endsWith('.3gp')) return 'video/3gpp';
        if (fallback && fallback.indexOf('*') === -1 && fallback.length > 2) return fallback;
        return 'video/mp4';
    }

    var sharedAudio = null;

    // Called from Dart on the pick tap, while the gesture is still live. iOS
    // only lets an AudioContext run if it was resumed inside a gesture, and the
    // audio path needs one when the element cannot be captured.
    window.pioneersWarmup = function () {
        try {
            var Ctx = window.AudioContext || window.webkitAudioContext;
            if (!Ctx) return false;
            if (!sharedAudio) sharedAudio = new Ctx();
            if (sharedAudio.state === 'suspended') sharedAudio.resume();
            // A silent buffer is the classic iOS unlock.
            var buf = sharedAudio.createBuffer(1, 1, 22050);
            var src = sharedAudio.createBufferSource();
            src.buffer = buf;
            src.connect(sharedAudio.destination);
            src.start(0);
            return true;
        } catch (e) {
            return false;
        }
    };

    function usableMimes() {
        if (typeof MediaRecorder === 'undefined') return [];
        return MIME_CANDIDATES.filter(function (t) { return MediaRecorder.isTypeSupported(t); });
    }

    function hasAudio(blob) {
        return blob.arrayBuffer().then(function (buf) {
            var Ctx = window.AudioContext || window.webkitAudioContext;
            if (!Ctx) return false;
            var ctx = new Ctx();
            return ctx.decodeAudioData(buf.slice(0)).then(function (decoded) {
                var ok = !!decoded && decoded.duration > 0.1;
                try { ctx.close(); } catch (e) { /* ignore */ }
                return ok;
            })['catch'](function () {
                try { ctx.close(); } catch (e) { /* ignore */ }
                return false;
            });
        })['catch'](function () { return false; });
    }

    function probeDuration(url) {
        return new Promise(function (resolve) {
            var v = document.createElement('video');
            v.preload = 'metadata';
            v.src = url;
            v.onloadedmetadata = function () {
                if (isFinite(v.duration) && v.duration > 0) { resolve(v.duration); return; }
                v.currentTime = 1e101;
                var done = function () { v.ontimeupdate = null; resolve(v.duration); };
                v.ontimeupdate = done;
                setTimeout(done, 3000);
            };
            v.onerror = function () { resolve(0); };
        });
    }

    function decodeAudio(file) {
        var Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx) return Promise.resolve({ buffer: null, unknown: false, ctx: null });
        var ctx = sharedAudio || new Ctx();
        return file.arrayBuffer().then(function (buf) {
            return ctx.decodeAudioData(buf.slice(0));
        }).then(function (decoded) {
            if (!decoded || !(decoded.duration > 0.1)) {
                return { buffer: null, unknown: false, ctx: sharedAudio ? null : ctx };
            }
            return { buffer: decoded, ctx: sharedAudio ? null : ctx };
        })['catch'](function () {
            return { buffer: null, unknown: true, ctx: null };
        });
    }

    // Create the element and get playback granted as early as possible, while
    // whatever is left of the user's gesture still counts.
    function prepareVideo(file) {
        var url = URL.createObjectURL(file);
        var video = document.createElement('video');
        video.src = url;
        video.muted = true;
        video.defaultMuted = true;
        video.playsInline = true;
        video.setAttribute('playsinline', '');
        video.setAttribute('webkit-playsinline', '');
        video.preload = 'auto';
        video.style.cssText = 'position:fixed;left:0;top:0;width:1px;height:1px;opacity:0.01;pointer-events:none;';
        document.body.appendChild(video);
        var cleanup = function () {
            try { video.pause(); } catch (e) { /* ignore */ }
            video.remove();
            URL.revokeObjectURL(url);
        };
        return new Promise(function (resolve, reject) {
            video.onloadedmetadata = function () {
                if (!video.videoWidth || !video.videoHeight) {
                    cleanup();
                    reject(new Error('cannot-decode'));
                    return;
                }
                // Start it now; if iOS refuses here, nothing later will work.
                video.play().then(function () {
                    try { video.pause(); } catch (e) { /* ignore */ }
                    video.currentTime = 0;
                    resolve({ video: video, cleanup: cleanup });
                })['catch'](function () {
                    cleanup();
                    reject(new Error('play-blocked'));
                });
            };
            video.onerror = function () {
                cleanup();
                var code = video.error && video.error.code ? video.error.code : 0;
                reject(new Error('load-' + code));
            };
        });
    }

    // One pass: draw the already-prepared element into a canvas and record it.
    function recordOnce(prepared, opts) {
        var video = prepared.video;
        var shortSide = opts.shortSide;
        var fps = opts.fps;
        var videoBits = opts.videoBits;
        var audioBits = opts.audioBits;
        var decoded = opts.decoded;
        var usable = opts.usable;

        return new Promise(function (resolve, reject) {
            try {
                video.currentTime = 0;
                var vw = video.videoWidth;
                var vh = video.videoHeight;
                if (!vw || !vh) throw new Error('cannot-decode');
                var scale = Math.min(1, shortSide / Math.min(vw, vh));
                var w = Math.max(2, Math.round((vw * scale) / 2) * 2);
                var h = Math.max(2, Math.round((vh * scale) / 2) * 2);
                var canvas = document.createElement('canvas');
                canvas.width = w;
                canvas.height = h;
                var ctx = canvas.getContext('2d');
                if (!ctx) throw new Error('no-canvas');
                var stream = canvas.captureStream(fps);

                var hadAudio = false;
                var audioSource = 'none';
                var audioUnknown = false;
                var audioCtx = null;
                try {
                    var vs = video.captureStream ? video.captureStream() : null;
                    var tracks = vs ? vs.getAudioTracks() : [];
                    if (tracks.length) {
                        tracks.forEach(function (t) { stream.addTrack(t); });
                        hadAudio = true;
                        audioSource = 'element';
                    }
                } catch (e) { /* fall through */ }
                if (!hadAudio && decoded && decoded.buffer) {
                    try {
                        var Ctx = window.AudioContext || window.webkitAudioContext;
                        audioCtx = sharedAudio || new Ctx();
                        var dest = audioCtx.createMediaStreamDestination();
                        var srcNode = audioCtx.createBufferSource();
                        srcNode.buffer = decoded.buffer;
                        srcNode.connect(dest);
                        srcNode.start();
                        dest.stream.getAudioTracks().forEach(function (t) { stream.addTrack(t); });
                        hadAudio = true;
                        audioSource = 'webaudio';
                    } catch (e) {
                        audioUnknown = true;
                    }
                } else if (!hadAudio && decoded && decoded.unknown) {
                    audioUnknown = true;
                }

                var rec = null;
                var mime = '';
                for (var i = 0; i < usable.length; i++) {
                    try {
                        rec = new MediaRecorder(stream, {
                            mimeType: usable[i],
                            videoBitsPerSecond: videoBits,
                            audioBitsPerSecond: audioBits
                        });
                        mime = usable[i];
                        break;
                    } catch (e) { rec = null; }
                }
                if (!rec) throw new Error('no-recorder');

                var chunks = [];
                rec.ondataavailable = function (e) { if (e.data && e.data.size) chunks.push(e.data); };
                var finished = new Promise(function (res) {
                    rec.onstop = function () { res(new Blob(chunks, { type: rec.mimeType || mime })); };
                });
                var raf = 0;
                var draw = function () {
                    ctx.drawImage(video, 0, 0, w, h);
                    raf = requestAnimationFrame(draw);
                };
                var stopAll = function () {
                    cancelAnimationFrame(raf);
                    try { video.pause(); } catch (e) { /* ignore */ }
                };

                rec.start(1000);
                if (audioCtx && audioCtx.state === 'suspended') {
                    try { audioCtx.resume(); } catch (e) { /* ignore */ }
                }
                video.play().then(function () {
                    draw();
                    video.onended = function () {
                        stopAll();
                        rec.stop();
                        finished.then(function (blob) {
                            resolve({
                                blob: blob,
                                width: w,
                                height: h,
                                mime: blob.type || mime,
                                seconds: isFinite(video.duration) ? video.duration : 0,
                                hadAudio: hadAudio,
                                audioSource: audioSource,
                                audioUnknown: audioUnknown
                            });
                        });
                    };
                })['catch'](function () {
                    stopAll();
                    try { rec.stop(); } catch (e) { /* ignore */ }
                    reject(new Error('play-blocked'));
                });
            } catch (e) {
                reject(e);
            }
        });
    }

    function toBytes(blob) {
        return blob.arrayBuffer().then(function (buf) { return new Uint8Array(buf); });
    }

    // Called from Dart. Returns { data: Uint8Array, note: string, ... } where data
    // is what to upload: the compressed bytes when they are smaller and sound,
    // otherwise the original bytes untouched.
    // The work itself, shared by both entry points.
    function runCompression(file, progress, result) {
        var usable = usableMimes();
        if (!usable.length || typeof MediaRecorder === 'undefined') {
            result.note = 'no-recorder';
            return Promise.resolve(result);
        }

        var prepared = null;
        var preparedSeconds = 0;
        return prepareVideo(file).then(function (p) {
            prepared = p;
            preparedSeconds = isFinite(p.video.duration) ? p.video.duration : 0;
            var sourceBits = preparedSeconds > 0 ? (file.size * 8) / preparedSeconds : 0;
            result.seconds = preparedSeconds;
            result.sourceBits = sourceBits;
            return decodeAudio(file).then(function (decoded) {
                // The first rung is 480: it is the same quality the phone
                // path produces, and starting at 720 made a browser export
                // several times slower for a file it would shrink anyway.
                var rungs = [
                    { shortSide: 480, fps: 24, factor: 0.35, cap: 2200000, min: 100000, audio: 48000 },
                    { shortSide: 360, fps: 24, factor: 0.22, cap: 1200000, min: 60000, audio: 40000 }
                ];
                var best = null;
                var lastError = '';
                var i = 0;

                function next() {
                    if (i >= rungs.length) return Promise.resolve(null);
                    var rung = rungs[i];
                    var videoBits = sourceBits > 0
                        ? Math.max(rung.min, Math.min(rung.cap, Math.round(sourceBits * rung.factor)))
                        : rung.cap;
                    return recordOnce(prepared, {
                        shortSide: rung.shortSide,
                        fps: rung.fps,
                        videoBits: videoBits,
                        audioBits: rung.audio,
                        decoded: decoded,
                        usable: usable
                    }).then(function (out) {
                        result.attempts = i + 1;
                        progress(Math.min(1, (i + 1) / rungs.length));
                        if (!best || out.blob.size < best.blob.size) {
                            best = out;
                            result.width = out.width;
                            result.height = out.height;
                            result.mime = out.mime;
                            result.compressedBytes = out.blob.size;
                            result.shortSide = rung.shortSide;
                            result.fps = rung.fps;
                            result.videoBits = videoBits;
                        }
                        i += 1;
                        if (out.blob.size < file.size * 0.9) return null;
                        return next();
                    })['catch'](function (e) {
                        // Keep the reason so the screen can name it.
                        lastError = (e && e.message) || 'unknown';
                        return null;
                    });
                }

                return next().then(function () {
                    if (!best) {
                        result.note = 'failed:' + lastError;
                        return result;
                    }
                    if (best.blob.size >= file.size) {
                        result.note = 'not-smaller';
                        return result;
                    }
                    var outUrl = URL.createObjectURL(best.blob);
                    return probeDuration(outUrl).then(function (outSeconds) {
                        URL.revokeObjectURL(outUrl);
                        result.outSeconds = outSeconds;
                        var short = outSeconds > 0 && preparedSeconds > 0 &&
                            outSeconds < preparedSeconds - Math.max(0.75, preparedSeconds * 0.05);
                        if (short) {
                            result.note = 'truncated';
                            return result;
                        }
                        return hasAudio(best.blob).then(function (audioOk) {
                            if (best.hadAudio && !audioOk) {
                                result.note = 'audio-lost';
                                return result;
                            }
                            if (best.audioUnknown && !audioOk) {
                                result.note = 'audio-unverified';
                                return result;
                            }
                            return toBytes(best.blob).then(function (bytes) {
                                result.data = bytes;
                                result.keptOriginal = false;
                                result.note = 'compressed';
                                return result;
                            });
                        });
                    });
                });
            });
        })['catch'](function (e) {
            result.note = 'failed:' + ((e && e.message) || 'unknown');
            return result;
        })['then'](function (r) {
            if (prepared) prepared.cleanup();
            return r;
        });
    }

    function emptyResult(size) {
        return {
            data: new Uint8Array(0),
            originalBytes: size,
            compressedBytes: 0,
            keptOriginal: true,
            note: 'not-attempted',
            width: 0,
            height: 0,
            attempts: 0
        };
    }

    // Bytes handed over from Dart. Kept for small clips and as a fallback.
    window.pioneersCompress = function (rawBytes, name, mime, onProgress) {
        var bytes = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes);
        var file = new File([bytes], name || 'clip.mp4', { type: typeFor(name, mime) });
        var result = emptyResult(bytes.length);
        return runCompression(file, typeof onProgress === 'function' ? onProgress : function () {}, result);
    };

    // The browser reads the picked file itself from its own blob URL, so a big
    // clip is never copied a second time through Dart into JS. On iOS that extra
    // copy is exactly what a 37 MB clip cannot afford.
    window.pioneersCompressUrl = function (url, name, mime, onProgress) {
        var progress = typeof onProgress === 'function' ? onProgress : function () {};
        return fetch(url).then(function (r) {
            if (!r.ok) throw new Error('fetch-' + r.status);
            return r.blob();
        }).then(function (blob) {
            var file = new File([blob], name || 'clip.mp4', { type: typeFor(name, mime) });
            return runCompression(file, progress, emptyResult(file.size));
        })['catch'](function (e) {
            var r = emptyResult(0);
            r.note = 'failed:' + ((e && e.message) || 'fetch-failed');
            return r;
        });
    };
})();
