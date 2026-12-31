// public/js/face.js
// Loads face-api.js models and exposes helpers for descriptor generation + matching
(async function () {
    const MODEL_URL = 'https://cdn.jsdelivr.net/npm/@vladmandic/face-api@1.7.12/model';
    let modelsLoaded = false;

    async function loadModels() {
        if (modelsLoaded) return;

        // ✅ Ye 2 lines add karo — backend initialize karo pehle
        await faceapi.tf.setBackend('webgl');  // ya 'wasm' agar WebGL fail ho
        await faceapi.tf.ready();

        await Promise.all([
            faceapi.nets.tinyFaceDetector.loadFromUri(MODEL_URL),
            faceapi.nets.faceLandmark68Net.loadFromUri(MODEL_URL),
            faceapi.nets.faceRecognitionNet.loadFromUri(MODEL_URL),
        ]);
        modelsLoaded = true;
    }

    // Returns { descriptor: number[128], box } or throws if no face found
    async function getDescriptorFromVideo(videoEl) {
        await loadModels();
        const options = new faceapi.TinyFaceDetectorOptions({ inputSize: 416, scoreThreshold: 0.5 });
        const result = await faceapi
            .detectSingleFace(videoEl, options)
            .withFaceLandmarks()
            .withFaceDescriptor();
        if (!result) throw new Error('No face detected. Center the face, improve lighting, and try again.');
        return { descriptor: Array.from(result.descriptor), box: result.detection.box };
    }

    // Returns { descriptor: number[128] } from an image/canvas element
    async function getDescriptorFromImage(imgEl) {
        await loadModels();
        const options = new faceapi.TinyFaceDetectorOptions({ inputSize: 416, scoreThreshold: 0.5 });
        const result = await faceapi
            .detectSingleFace(imgEl, options)
            .withFaceLandmarks()
            .withFaceDescriptor();
        if (!result) throw new Error('No face detected in captured photo.');
        return { descriptor: Array.from(result.descriptor) };
    }

    // Euclidean distance between two 128-d descriptors (lower = more similar; ~0.6 is typical threshold)
    function distance(a, b) {
        if (!a || !b || a.length !== b.length) return Infinity;
        let sum = 0;
        for (let i = 0; i < a.length; i++) {
            const d = a[i] - b[i];
            sum += d * d;
        }
        return Math.sqrt(sum);
    }

    // Find best match among employees [{employeeId, name, descriptor}]
    // Returns { match, distance, confidence } or { match: null }
    function findBestMatch(descriptor, employees, threshold = 0.6) {
        let best = null;
        let bestDist = Infinity;
        for (const emp of employees) {
            const d = distance(descriptor, emp.descriptor);
            if (d < bestDist) {
                bestDist = d;
                best = emp;
            }
        }
        if (!best || bestDist > threshold) return { match: null, distance: bestDist, confidence: 0 };
        const confidence = Math.max(0, Math.min(1, 1 - bestDist / threshold));
        return { match: best, distance: bestDist, confidence };
    }

    window.AttendlyFace = { loadModels, getDescriptorFromVideo, getDescriptorFromImage, distance, findBestMatch };
})();