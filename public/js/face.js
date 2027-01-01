// Attendly face recognition helpers.
(function () {
  const MODEL_URL = 'https://cdn.jsdelivr.net/npm/@vladmandic/face-api@1.7.12/model';
  let modelsPromise = null;
  let detectorOptions = null;

  async function loadModels() {
    if (modelsPromise) return modelsPromise;
    modelsPromise = (async () => {
      try {
        let backendReady = false;
        try { backendReady = await faceapi.tf.setBackend('webgl'); } catch (_) { backendReady = false; }
        if (!backendReady) await faceapi.tf.setBackend('cpu');
        await faceapi.tf.ready();
        await Promise.all([
          faceapi.nets.tinyFaceDetector.loadFromUri(MODEL_URL),
          faceapi.nets.faceLandmark68Net.loadFromUri(MODEL_URL),
          faceapi.nets.faceRecognitionNet.loadFromUri(MODEL_URL)
        ]);
      } catch (error) {
        modelsPromise = null;
        throw new Error('Face recognition could not load. Check your connection and refresh the page.');
      }
    })();
    return modelsPromise;
  }

  async function getFaceSampleFromVideo(videoEl) {
    await loadModels();
    if (!videoEl || videoEl.readyState < 2 || !videoEl.videoWidth) {
      throw new Error('Camera is still starting. Please wait a moment.');
    }
    const options = detectorOptions || (detectorOptions = new faceapi.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: 0.52 }));
    const result = await faceapi.detectSingleFace(videoEl, options).withFaceLandmarks().withFaceDescriptor();
    if (!result) throw new Error('Face not detected. Look at the camera and improve the lighting.');
    const box = result.detection.box;
    const areaRatio = (box.width * box.height) / (videoEl.videoWidth * videoEl.videoHeight);
    if (areaRatio < 0.045) throw new Error('Move a little closer to the camera.');
    if (areaRatio > 0.72) throw new Error('Move a little farther from the camera.');
    const landmarks = result.landmarks;
    const leftEye = landmarks.getLeftEye();
    const rightEye = landmarks.getRightEye();
    const nose = landmarks.getNose();
    const eyeCenter = (leftEye.reduce((s, p) => s + p.x, 0) / leftEye.length +
      rightEye.reduce((s, p) => s + p.x, 0) / rightEye.length) / 2;
    const eyeSpan = Math.max(1, Math.abs(
      rightEye.reduce((s, p) => s + p.x, 0) / rightEye.length -
      leftEye.reduce((s, p) => s + p.x, 0) / leftEye.length
    ));
    const noseCenter = nose.reduce((s, p) => s + p.x, 0) / nose.length;
    const yaw = (noseCenter - eyeCenter) / eyeSpan;
    return {
      descriptor: Array.from(result.descriptor),
      box,
      score: result.detection.score,
      areaRatio,
      yaw,
      pose: yaw > 0.12 ? 'left' : yaw < -0.12 ? 'right' : 'center'
    };
  }

  async function getDescriptorFromVideo(videoEl) {
    const sample = await getFaceSampleFromVideo(videoEl);
    return { descriptor: sample.descriptor, box: sample.box };
  }

  async function getDescriptorFromImage(imgEl) {
    await loadModels();
    const options = detectorOptions || (detectorOptions = new faceapi.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: 0.52 }));
    const result = await faceapi.detectSingleFace(imgEl, options).withFaceLandmarks().withFaceDescriptor();
    if (!result) throw new Error('No face detected in captured photo.');
    return { descriptor: Array.from(result.descriptor) };
  }

  function distance(a, b) {
    if (!a || !b || a.length !== b.length) return Infinity;
    let sum = 0;
    for (let i = 0; i < a.length; i++) { const d = a[i] - b[i]; sum += d * d; }
    return Math.sqrt(sum);
  }

  function findBestMatch(descriptor, employees, threshold = 0.6) {
    let best = null, bestDist = Infinity;
    for (const emp of employees) {
      const samples = Array.isArray(emp.descriptors?.[0]) ? emp.descriptors : [emp.descriptor];
      for (const sample of samples) {
        const d = distance(descriptor, sample);
        if (d < bestDist) { bestDist = d; best = emp; }
      }
    }
    if (!best || bestDist > threshold) return { match: null, distance: bestDist, confidence: 0 };
    return { match: best, distance: bestDist, confidence: Math.max(0, Math.min(1, 1 - bestDist / threshold)) };
  }

  window.AttendlyFace = { loadModels, getFaceSampleFromVideo, getDescriptorFromVideo, getDescriptorFromImage, distance, findBestMatch };
})();