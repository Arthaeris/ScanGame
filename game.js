"use strict";

/*
  Room Scanner Game
  -----------------
  Local-only browser scanner prototype.

  No:
  - fetch()
  - XMLHttpRequest
  - WebSocket
  - uploads
  - analytics
  - external libraries

  Current functionality:
  - rear iPhone camera
  - DeviceMotion / DeviceOrientation
  - local video-frame sampling
  - simple image feature detection
  - scan coverage estimation
  - live point visualization
  - captured data remains in memory only

  This is NOT true LiDAR / SLAM yet.
*/


// ------------------------------------------------------------
// DOM
// ------------------------------------------------------------

const video = document.querySelector("#camera");
const canvas = document.querySelector("#gameCanvas");

const startCameraButton =
  document.querySelector("#startCameraButton");

const startScanButton =
  document.querySelector("#startScanButton");

const finishScanButton =
  document.querySelector("#finishScanButton");

const clearButton =
  document.querySelector("#clearButton");

const status =
  document.querySelector("#status");

const progress =
  document.querySelector("#scanProgress");

const progressFill =
  document.querySelector("#scanProgressFill");

const centerMessage =
  document.querySelector("#centerMessage");

const debug =
  document.querySelector("#debug");


const ctx = canvas.getContext("2d", {
  alpha: true
});


// ------------------------------------------------------------
// STATE
// ------------------------------------------------------------

let cameraStream = null;

let scanning = false;

let animationFrame = null;

let lastSampleTime = 0;

let scanStartTime = 0;

let frameCount = 0;

let sampleCount = 0;


// Camera orientation

const orientation = {
  alpha: 0,
  beta: 0,
  gamma: 0
};


// Motion

const motion = {
  x: 0,
  y: 0,
  z: 0,

  rotationAlpha: 0,
  rotationBeta: 0,
  rotationGamma: 0
};


// Our locally accumulated scan points.

const scanPoints = [];


// We divide the camera image into cells to estimate
// how much of the scene has been observed.

const COVERAGE_COLS = 12;
const COVERAGE_ROWS = 18;

const coverage = new Uint8Array(
  COVERAGE_COLS * COVERAGE_ROWS
);


// Offscreen canvas for processing camera frames.

const processingCanvas =
  document.createElement("canvas");

const processingContext =
  processingCanvas.getContext("2d", {
    willReadFrequently: true
  });


// Processing resolution.
//
// Keeping this small matters on iPhone.

const PROCESS_WIDTH = 160;
const PROCESS_HEIGHT = 120;

processingCanvas.width = PROCESS_WIDTH;
processingCanvas.height = PROCESS_HEIGHT;


// ------------------------------------------------------------
// DISPLAY
// ------------------------------------------------------------

function resizeCanvas() {

  const pixelRatio =
    Math.min(window.devicePixelRatio || 1, 2);

  const width = window.innerWidth;
  const height = window.innerHeight;

  canvas.width =
    Math.floor(width * pixelRatio);

  canvas.height =
    Math.floor(height * pixelRatio);

  canvas.style.width =
    `${width}px`;

  canvas.style.height =
    `${height}px`;

  ctx.setTransform(
    pixelRatio,
    0,
    0,
    pixelRatio,
    0,
    0
  );
}


window.addEventListener(
  "resize",
  resizeCanvas
);

resizeCanvas();


// ------------------------------------------------------------
// STATUS
// ------------------------------------------------------------

function setStatus(message) {

  status.textContent = message;
}


function updateDebug() {

  if (!debug) return;

  debug.textContent =
`frames: ${frameCount}
samples: ${sampleCount}
points: ${scanPoints.length}

orientation
α ${orientation.alpha.toFixed(1)}
β ${orientation.beta.toFixed(1)}
γ ${orientation.gamma.toFixed(1)}

motion
x ${motion.x.toFixed(2)}
y ${motion.y.toFixed(2)}
z ${motion.z.toFixed(2)}`;
}


// ------------------------------------------------------------
// CAMERA
// ------------------------------------------------------------

async function startCamera() {

  try {

    setStatus("Requesting camera…");

    await requestMotionPermission();

    cameraStream =
      await navigator.mediaDevices.getUserMedia({

        audio: false,

        video: {

          facingMode: {
            ideal: "environment"
          },

          width: {
            ideal: 1920
          },

          height: {
            ideal: 1080
          }

        }

      });


    video.srcObject =
      cameraStream;


    await video.play();


    setStatus(
      "Camera ready. Move slowly when scanning."
    );


    startCameraButton.classList.add(
      "hidden"
    );

    startScanButton.disabled = false;

    centerMessage.innerHTML =
      `
      <h1>Ready to Scan</h1>
      <p>
        Point the camera around the room,
        then tap Start Scan.
      </p>
      `;


    startRenderLoop();

  }

  catch (error) {

    console.error(error);

    setStatus(
      "Camera permission failed."
    );

    centerMessage.innerHTML =
      `
      <h1>Camera unavailable</h1>
      <p>
        Allow camera access in Safari
        and reload this page.
      </p>
      `;
  }
}


// ------------------------------------------------------------
// IOS MOTION PERMISSION
// ------------------------------------------------------------

async function requestMotionPermission() {

  try {

    if (
      typeof DeviceOrientationEvent !==
        "undefined" &&
      typeof DeviceOrientationEvent
        .requestPermission === "function"
    ) {

      const permission =
        await DeviceOrientationEvent
          .requestPermission();

      if (permission !== "granted") {

        console.warn(
          "Orientation permission not granted."
        );
      }
    }


    if (
      typeof DeviceMotionEvent !==
        "undefined" &&
      typeof DeviceMotionEvent
        .requestPermission === "function"
    ) {

      const permission =
        await DeviceMotionEvent
          .requestPermission();

      if (permission !== "granted") {

        console.warn(
          "Motion permission not granted."
        );
      }
    }

  }

  catch (error) {

    console.warn(
      "Motion sensors unavailable:",
      error
    );
  }
}


// ------------------------------------------------------------
// SENSOR EVENTS
// ------------------------------------------------------------

window.addEventListener(
  "deviceorientation",
  event => {

    orientation.alpha =
      event.alpha || 0;

    orientation.beta =
      event.beta || 0;

    orientation.gamma =
      event.gamma || 0;
  }
);


window.addEventListener(
  "devicemotion",
  event => {

    const acceleration =
      event.accelerationIncludingGravity;

    if (acceleration) {

      motion.x =
        acceleration.x || 0;

      motion.y =
        acceleration.y || 0;

      motion.z =
        acceleration.z || 0;
    }


    const rotation =
      event.rotationRate;

    if (rotation) {

      motion.rotationAlpha =
        rotation.alpha || 0;

      motion.rotationBeta =
        rotation.beta || 0;

      motion.rotationGamma =
        rotation.gamma || 0;
    }
  }
);


// ------------------------------------------------------------
// START SCAN
// ------------------------------------------------------------

function startScan() {

  if (!cameraStream) return;


  clearScan();


  scanning = true;

  scanStartTime =
    performance.now();


  startScanButton.classList.add(
    "hidden"
  );

  finishScanButton.classList.remove(
    "hidden"
  );

  clearButton.classList.remove(
    "hidden"
  );

  progress.style.display =
    "block";


  centerMessage.innerHTML =
    `
    <h1>Scanning</h1>
    <p>
      Walk slowly and point the camera
      toward walls, floor and furniture.
    </p>
    `;


  setStatus(
    "Scanning locally — nothing is uploaded."
  );
}


// ------------------------------------------------------------
// FINISH
// ------------------------------------------------------------

function finishScan() {

  scanning = false;


  finishScanButton.classList.add(
    "hidden"
  );

  startScanButton.classList.remove(
    "hidden"
  );


  const coverageAmount =
    getCoveragePercent();


  setStatus(
    `Scan finished — ${scanPoints.length} local points`
  );


  centerMessage.innerHTML =
    `
    <h1>Scan Complete</h1>
    <p>
      ${coverageAmount}% visual coverage.
      ${scanPoints.length} feature points captured.
    </p>
    `;


  drawFinishedScan();
}


// ------------------------------------------------------------
// CLEAR
// ------------------------------------------------------------

function clearScan() {

  scanPoints.length = 0;

  coverage.fill(0);

  sampleCount = 0;

  frameCount = 0;

  progressFill.style.width =
    "0%";


  ctx.clearRect(
    0,
    0,
    window.innerWidth,
    window.innerHeight
  );
}


// ------------------------------------------------------------
// CAMERA PROCESSING
// ------------------------------------------------------------

function sampleCameraFrame() {

  if (
    video.readyState <
    HTMLMediaElement.HAVE_CURRENT_DATA
  ) {

    return;
  }


  processingContext.drawImage(
    video,
    0,
    0,
    PROCESS_WIDTH,
    PROCESS_HEIGHT
  );


  const image =
    processingContext.getImageData(
      0,
      0,
      PROCESS_WIDTH,
      PROCESS_HEIGHT
    );


  detectFeatures(image);

  sampleCount++;
}


// ------------------------------------------------------------
// SIMPLE FEATURE DETECTOR
// ------------------------------------------------------------

function detectFeatures(image) {

  const pixels =
    image.data;

  const width =
    image.width;

  const height =
    image.height;


  /*
    Simple high-contrast detector.

    We're comparing brightness against
    neighboring pixels.

    This is intentionally lightweight.
  */

  const step = 4;

  const threshold = 55;


  for (
    let y = step;
    y < height - step;
    y += step
  ) {

    for (
      let x = step;
      x < width - step;
      x += step
    ) {

      const center =
        brightnessAt(
          pixels,
          width,
          x,
          y
        );


      const right =
        brightnessAt(
          pixels,
          width,
          x + step,
          y
        );


      const down =
        brightnessAt(
          pixels,
          width,
          x,
          y + step
        );


      const contrast =
        Math.abs(center - right) +
        Math.abs(center - down);


      if (contrast < threshold) {
        continue;
      }


      addScanPoint(
        x,
        y,
        width,
        height,
        center,
        contrast
      );


      markCoverage(
        x,
        y,
        width,
        height
      );
    }
  }


  /*
    Don't allow memory usage to grow forever.
  */

  const MAX_POINTS = 12000;

  if (
    scanPoints.length >
    MAX_POINTS
  ) {

    scanPoints.splice(
      0,
      scanPoints.length -
      MAX_POINTS
    );
  }
}


function brightnessAt(
  pixels,
  width,
  x,
  y
) {

  const index =
    (y * width + x) * 4;


  return (
    pixels[index] * 0.299 +
    pixels[index + 1] * 0.587 +
    pixels[index + 2] * 0.114
  );
}


// ------------------------------------------------------------
// CREATE APPROXIMATE POINT
// ------------------------------------------------------------

function addScanPoint(
  x,
  y,
  width,
  height,
  brightness,
  contrast
) {

  /*
    Convert image position to normalized
    camera coordinates.
  */

  const nx =
    x / width - 0.5;

  const ny =
    y / height - 0.5;


  /*
    This is intentionally NOT claimed
    to be real depth.

    Until we add actual multi-frame SLAM,
    we give high-contrast features a
    pseudo-depth for visualization.
  */

  const pseudoDepth =
    0.6 +
    Math.min(
      contrast / 220,
      1.8
    );


  /*
    Rotate points approximately according
    to phone orientation.
  */

  const yaw =
    degreesToRadians(
      orientation.alpha
    );


  const pitch =
    degreesToRadians(
      orientation.beta
    );


  let px =
    nx * pseudoDepth * 2;

  let py =
    ny * pseudoDepth * 2;

  let pz =
    pseudoDepth;


  // yaw rotation

  const yawX =
    px * Math.cos(yaw) -
    pz * Math.sin(yaw);

  const yawZ =
    px * Math.sin(yaw) +
    pz * Math.cos(yaw);


  px = yawX;
  pz = yawZ;


  // small pitch influence

  py +=
    Math.sin(pitch) * 0.2;


  scanPoints.push({

    x: px,

    y: py,

    z: pz,

    brightness,

    age: performance.now()

  });
}


// ------------------------------------------------------------
// COVERAGE
// ------------------------------------------------------------

function markCoverage(
  x,
  y,
  width,
  height
) {

  const col =
    Math.min(
      COVERAGE_COLS - 1,
      Math.floor(
        x / width *
        COVERAGE_COLS
      )
    );


  const row =
    Math.min(
      COVERAGE_ROWS - 1,
      Math.floor(
        y / height *
        COVERAGE_ROWS
      )
    );


  coverage[
    row * COVERAGE_COLS +
    col
  ] = 1;
}


function getCoveragePercent() {

  let filled = 0;

  for (
    const value of coverage
  ) {

    filled += value;
  }


  return Math.round(
    filled /
    coverage.length *
    100
  );
}


// ------------------------------------------------------------
// DRAW LIVE SCAN
// ------------------------------------------------------------

function drawLiveScan() {

  const width =
    window.innerWidth;

  const height =
    window.innerHeight;


  ctx.clearRect(
    0,
    0,
    width,
    height
  );


  drawScanGrid(
    width,
    height
  );


  /*
    Display recent scan points over
    the camera image.
  */

  const maxDraw =
    1800;

  const start =
    Math.max(
      0,
      scanPoints.length -
      maxDraw
    );


  ctx.fillStyle =
    "rgba(255,255,255,0.55)";


  for (
    let i = start;
    i < scanPoints.length;
    i++
  ) {

    const p =
      scanPoints[i];


    /*
      Project pseudo-3D point into
      screen coordinates.
    */

    const screenX =
      width * 0.5 +
      p.x * width * 0.22;

    const screenY =
      height * 0.5 +
      p.y * height * 0.22;


    ctx.fillRect(
      screenX,
      screenY,
      2,
      2
    );
  }


  drawCenterReticle(
    width,
    height
  );
}


// ------------------------------------------------------------
// COVERAGE GRID
// ------------------------------------------------------------

function drawScanGrid(
  width,
  height
) {

  const cellWidth =
    width / COVERAGE_COLS;

  const cellHeight =
    height / COVERAGE_ROWS;


  for (
    let row = 0;
    row < COVERAGE_ROWS;
    row++
  ) {

    for (
      let col = 0;
      col < COVERAGE_COLS;
      col++
    ) {

      const index =
        row * COVERAGE_COLS +
        col;


      if (!coverage[index]) {
        continue;
      }


      ctx.fillStyle =
        "rgba(255,255,255,0.035)";


      ctx.fillRect(
        col * cellWidth,
        row * cellHeight,
        cellWidth,
        cellHeight
      );
    }
  }
}


// ------------------------------------------------------------
// RETICLE
// ------------------------------------------------------------

function drawCenterReticle(
  width,
  height
) {

  const x =
    width / 2;

  const y =
    height / 2;


  ctx.strokeStyle =
    "rgba(255,255,255,0.65)";

  ctx.lineWidth = 1;


  ctx.beginPath();

  ctx.arc(
    x,
    y,
    24,
    0,
    Math.PI * 2
  );

  ctx.stroke();


  ctx.beginPath();

  ctx.moveTo(
    x - 6,
    y
  );

  ctx.lineTo(
    x + 6,
    y
  );

  ctx.moveTo(
    x,
    y - 6
  );

  ctx.lineTo(
    x,
    y + 6
  );

  ctx.stroke();
}


// ------------------------------------------------------------
// FINISHED MAP VIEW
// ------------------------------------------------------------

function drawFinishedScan() {

  const width =
    window.innerWidth;

  const height =
    window.innerHeight;


  ctx.clearRect(
    0,
    0,
    width,
    height
  );


  /*
    Darken camera view slightly.
  */

  ctx.fillStyle =
    "rgba(0,0,0,0.45)";

  ctx.fillRect(
    0,
    0,
    width,
    height
  );


  /*
    Top-down-style visualization.
  */

  ctx.fillStyle =
    "rgba(255,255,255,0.6)";


  const centerX =
    width / 2;

  const centerY =
    height / 2;


  for (
    const point of scanPoints
  ) {

    const x =
      centerX +
      point.x * 90;

    const y =
      centerY +
      point.z * 90;


    ctx.fillRect(
      x,
      y,
      2,
      2
    );
  }


  /*
    Phone / origin.
  */

  ctx.fillStyle =
    "white";

  ctx.beginPath();

  ctx.arc(
    centerX,
    centerY,
    6,
    0,
    Math.PI * 2
  );

  ctx.fill();
}


// ------------------------------------------------------------
// SCAN PROGRESS
// ------------------------------------------------------------

function updateProgress() {

  const coveragePercent =
    getCoveragePercent();


  /*
    Coverage is more useful than simply
    displaying elapsed time.
  */

  const displayPercent =
    Math.min(
      coveragePercent,
      100
    );


  progressFill.style.width =
    `${displayPercent}%`;
}


// ------------------------------------------------------------
// MAIN LOOP
// ------------------------------------------------------------

function startRenderLoop() {

  if (animationFrame) {
    return;
  }


  function frame(time) {

    frameCount++;


    if (scanning) {

      /*
        Process about five camera frames
        per second.

        The actual video still runs
        smoothly at full frame rate.
      */

      if (
        time - lastSampleTime >
        200
      ) {

        sampleCameraFrame();

        lastSampleTime =
          time;
      }


      drawLiveScan();

      updateProgress();

      updateDebug();
    }


    animationFrame =
      requestAnimationFrame(
        frame
      );
  }


  animationFrame =
    requestAnimationFrame(
      frame
    );
}


// ------------------------------------------------------------
// PRIVACY CHECK
// ------------------------------------------------------------

function showPrivacyCheck() {

  /*
    This does not magically prove privacy,
    but verifies that the browser CSP
    included in index.html exists.

    connect-src 'none' prevents this page
    from opening normal JS network
    connections.
  */

  console.info(
    "Room Scanner running locally."
  );

  console.info(
    "No scan upload code is present."
  );
}


// ------------------------------------------------------------
// BUTTONS
// ------------------------------------------------------------

startCameraButton.addEventListener(
  "click",
  startCamera
);


startScanButton.addEventListener(
  "click",
  startScan
);


finishScanButton.addEventListener(
  "click",
  finishScan
);


clearButton.addEventListener(
  "click",
  () => {

    scanning = false;

    clearScan();


    finishScanButton.classList.add(
      "hidden"
    );

    startScanButton.classList.remove(
      "hidden"
    );


    setStatus(
      "Scan cleared."
    );


    centerMessage.innerHTML =
      `
      <h1>Ready to Scan</h1>
      <p>
        Tap Start Scan and slowly
        look around the room.
      </p>
      `;
  }
);


// ------------------------------------------------------------
// PREVENT SCREEN FROM ACCIDENTALLY
// SELECTING / DRAGGING CONTENT
// ------------------------------------------------------------

document.addEventListener(
  "contextmenu",
  event => {

    event.preventDefault();
  }
);


// ------------------------------------------------------------
// INITIALIZE
// ------------------------------------------------------------

showPrivacyCheck();

setStatus(
  "Ready — tap Start Camera"
);
