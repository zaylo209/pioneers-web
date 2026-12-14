// In-app video compression for the web build.
//
// Loaded by web/index.html and called from Dart (lib/compress_web.dart) with the
// picked clip's bytes. It re-encodes the clip on the device so the upload is
// smaller, and it can never hand back something bigger than what came in: if no
// attempt beats the original, the original bytes are returned unchanged.
//
// Same rules as the test page this was proved on:
// - the target bitrate is derived from the source's own bits per second,
// - the output resolution is capped, and a lower setting is tried if the first
//   result is not smaller (some phones ignore the bitrate hint),
// - a result that is not smaller, or that loses audio or length, is discarded.

(function () {
    'use strict';

    var MIME_CANDIDATES = [
        'video/mp4',
        'video/webm;codecs=vp9,opus',
        'video/webm;codecs=vp8,opus',
        'video/webm'
    ];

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
        var ctx = new Ctx();
        return file.arrayBuffer().then(function (buf) {
            return ctx.decodeAudioData(buf.slice(0));
        }).then(function (decoded) {
            if (!decoded || !(decoded.duration > 0.1)) {
                try { ctx.close(); } catch (e) { /* ignore */ }
                return { buffer: null, unknown: false, ctx: null };
            }
            return { buffer: decoded, ctx: ctx };
        })['catch'](function () {
            try { ctx.close(); } catch (e) { /* ignore */ }
            return { buffer: null, unknown: true, ctx: null };
        });
    }

    function recordOnce(file, opts) {
        var shortSide = opts.shortSide;
        var fps = opts.fps;
        var videoBits = opts.videoBits;
        var audioBits = opts.audioBits;
        var decoded = opts.decoded;
        var usable = opts.usable;
        var srcUrl = URL.createObjectURL(file);
        var video = document.createElement('video');
        video.src = srcUrl;
        video.muted = true;
        video.defaultMuted = true;
        video.playsInline = true;
        video.setAttribute('playsinline', '');
        video.setAttribute('webkit-playsinline', '');
        video.preload = 'auto';
        video.style.cssText = 'position:fixed;left:0;top:0;width:1px;height:1px;opacity:0.01;pointer-events:none;';
        document.body.appendChild(video);

        var audioCtx = null;
        var rec = null;
        var raf = 0;

        function cleanup() {
            cancelAnimationFrame(raf);
            try { video.pause(); } catch (e) { /* ignore */ }
            video.remove();
            URL.revokeObjectURL(srcUrl);
            if (audioCtx) { try { audioCtx.close(); } catch (e) { /* ignore */ } }
            if (decoded && decoded.ctx) { try { decoded.ctx.close(); } catch (e) { /* ignore */ } }
        }

        return new Promise(function (resolve, reject) {
            video.onloadedmetadata = function () {
                try {
                    if (!video.videoWidth || !video.videoHeight) {
                        throw new Error('cannot-decode');
                    }
                    var vw = video.videoWidth;
                    var vh = video.videoHeight;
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
                            audioCtx = new Ctx();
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
                    var draw = function () {
                        ctx.drawImage(video, 0, 0, w, h);
                        raf = requestAnimationFrame(draw);
                    };
                    rec.start(1000);
                    video.play().then(function () {
                        if (audioCtx) { try { audioCtx.resume(); } catch (e) { /* ignore */ } }
                        draw();
                        video.onended = function () {
                            cancelAnimationFrame(raf);
                            rec.stop();
                            finished.then(function (blob) {
                                cleanup();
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
                        try { rec.stop(); } catch (e) { /* ignore */ }
                        cleanup();
                        reject(new Error('play-blocked'));
                    });
                } catch (e) {
                    cleanup();
                    reject(e);
                }
            };
            video.onerror = function () {
                cleanup();
                reject(new Error('cannot-read'));
            };
        });
    }

    function toBytes(blob) {
        return blob.arrayBuffer().then(function (buf) { return new Uint8Array(buf); });
    }

    // Called from Dart. Returns { data: Uint8Array, ... } where data is what to
    // upload: the compressed bytes when they are smaller and sound, otherwise the
    // original bytes untouched.
    window.pioneersCompress = function (rawBytes, name, mime, onProgress) {
        var originalBytes = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes);
        var progress = typeof onProgress === 'function' ? onProgress : function () {};
        var file = new File([originalBytes], name || 'clip.mp4', { type: mime || 'video/mp4' });
        var result = {
            data: originalBytes,
            originalBytes: originalBytes.length,
            compressedBytes: 0,
            keptOriginal: true,
            note: 'not-attempted',
            width: 0,
            height: 0,
            attempts: 0
        };

        var usable = usableMimes();
        if (!usable.length || typeof MediaRecorder === 'undefined') {
            result.note = 'no-recorder';
            return Promise.resolve(result);
        }

        var probeUrl = URL.createObjectURL(file);
        return probeDuration(probeUrl).then(function (seconds) {
            URL.revokeObjectURL(probeUrl);
            var sourceBits = seconds > 0 ? (file.size * 8) / seconds : 0;
            result.seconds = seconds;
            result.sourceBits = sourceBits;
            return decodeAudio(file).then(function (decoded) {
                var rungs = [
                    { shortSide: 720, fps: 30, factor: 0.55, cap: 4000000, min: 180000, audio: 64000 },
                    { shortSide: 480, fps: 24, factor: 0.35, cap: 2200000, min: 100000, audio: 48000 },
                    { shortSide: 360, fps: 24, factor: 0.22, cap: 1200000, min: 60000, audio: 40000 }
                ];
                var best = null;
                var i = 0;

                function next() {
                    if (i >= rungs.length) return Promise.resolve(null);
                    var rung = rungs[i];
                    var videoBits = sourceBits > 0
                        ? Math.max(rung.min, Math.min(rung.cap, Math.round(sourceBits * rung.factor)))
                        : rung.cap;
                    return recordOnce(file, {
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
                    })['catch'](function () {
                        // A settings rung the browser refuses ends the ladder; keep
                        // whatever already came out (if anything).
                        return null;
                    });
                }

                return next().then(function () {
                    if (!best) {
                        result.note = 'no-attempt-succeeded';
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
                        var short = outSeconds > 0 && seconds > 0 &&
                            outSeconds < seconds - Math.max(0.75, seconds * 0.05);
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
            result.note = (e && e.message) || 'failed';
            return result;
        });
    };
})();
