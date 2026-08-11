"use strict";

/*
  ==============================================================
  LOCAL ROOM SCANNER + FIRST PERSON GAME
  ==============================================================

  Files:
      index.html
      game.js

  No external libraries.
  No fetch().
  No WebSockets.
  No uploads.
  No CDN.

  Pipeline:

      iPhone camera
          ↓
      grayscale frames
          ↓
      feature detection
          ↓
      multi-frame block matching
          ↓
      approximate optical flow / parallax
          ↓
      rough radial depth map
          ↓
      simplified room boundary
          ↓
      raycast first-person renderer
          ↓
      left joystick  = move
      right joystick = look

  IMPORTANT:

  This is NOT true LiDAR and NOT full SLAM.

  Safari currently does not expose the iPhone's LiDAR map to a normal
  webpage, so depth below is inferred approximately from visual motion.

  It is intentionally designed to make a PLAYABLE room approximation,
  rather than an architecturally accurate scan.
*/


// ==============================================================
// DOM
// ==============================================================

const video =
  document.querySelector("#camera");

const canvas =
  document.querySelector("#gameCanvas");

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


const ctx =
  canvas.getContext("2d", {
    alpha: true
  });


// ==============================================================
// CONSTANTS
// ==============================================================

const TAU =
  Math.PI * 2;

const DEG =
  Math.PI / 180;


/*
  Camera processing resolution.

  Deliberately low.

  Computer vision becomes dramatically more expensive as resolution
  increases.
*/

const CV_WIDTH = 128;
const CV_HEIGHT = 96;


/*
  Number of angular slices around the player.

  180 means each bin represents approximately 2 degrees.
*/

const MAP_BINS = 180;


/*
  We don't know real metric scale from monocular vision.

  These values define the "game-world" interpretation.
*/

const MIN_WALL_DISTANCE = 1.4;
const MAX_WALL_DISTANCE = 7.0;
const DEFAULT_WALL_DISTANCE = 4.0;


/*
  Gameplay
*/

const PLAYER_RADIUS = 0.22;

const MOVE_SPEED = 2.1;

const TURN_SPEED = 2.1;

const FOV = 72 * DEG;

const MAX_RAY_DISTANCE = 12;


// ==============================================================
// APP STATE
// ==============================================================

let cameraStream = null;

let scanning = false;

let playing = false;

let animationFrame = null;

let lastTime =
  performance.now();

let lastCVTime = 0;


/*
  Device orientation.
*/

const orientation = {

  alpha: 0,
  beta: 0,
  gamma: 0,

  available: false

};


/*
  Device acceleration.

  We DON'T integrate this into position because phone accelerometers
  drift too badly for useful indoor positioning without proper SLAM.

  We still use it to estimate whether the device is moving.
*/

const motion = {

  x: 0,
  y: 0,
  z: 0,

  magnitude: 0

};


// ==============================================================
// CAMERA VISION BUFFERS
// ==============================================================

const cvCanvas =
  document.createElement("canvas");

cvCanvas.width =
  CV_WIDTH;

cvCanvas.height =
  CV_HEIGHT;


const cvCtx =
  cvCanvas.getContext(
    "2d",
    {
      willReadFrequently: true
    }
  );


let previousGray = null;

let currentGray = null;

let previousFeatures = [];


/*
  Tracked points used for visualization.
*/

let trackedPoints = [];


/*
  Radial room scan.

  Each bin holds our best estimate for the wall distance in that
  direction.

  Infinity means "not scanned yet".
*/

const radialDepth =
  new Float32Array(MAP_BINS);

const radialConfidence =
  new Float32Array(MAP_BINS);


/*
  Number of angular sectors we've actually looked toward.
*/

const scannedAngles =
  new Uint8Array(MAP_BINS);


// ==============================================================
// PLAYER
// ==============================================================

const player = {

  x: 0,
  z: 0,

  yaw: 0,

  pitch: 0

};


// ==============================================================
// JOYSTICK STATE
// ==============================================================

const moveStick = {

  x: 0,
  y: 0,

  active: false,
  pointerId: null

};


const lookStick = {

  x: 0,
  y: 0,

  active: false,
  pointerId: null

};


// ==============================================================
// UTILITY
// ==============================================================

function clamp(
  value,
  min,
  max
) {

  return Math.max(
    min,
    Math.min(
      max,
      value
    )
  );
}


function lerp(
  a,
  b,
  t
) {

  return (
    a +
    (b - a) * t
  );
}


function normalizeAngle(angle) {

  angle %= TAU;

  if (angle < 0) {
    angle += TAU;
  }

  return angle;
}


function angleDifference(
  a,
  b
) {

  let d =
    normalizeAngle(a) -
    normalizeAngle(b);

  if (d > Math.PI) {
    d -= TAU;
  }

  if (d < -Math.PI) {
    d += TAU;
  }

  return d;
}


function angleToBin(angle) {

  angle =
    normalizeAngle(angle);

  return Math.floor(
    angle / TAU *
    MAP_BINS
  ) % MAP_BINS;
}


function binToAngle(bin) {

  return (
    bin /
    MAP_BINS *
    TAU
  );
}


function setStatus(text) {

  status.textContent =
    text;
}


// ==============================================================
// INITIAL ROOM MAP
// ==============================================================

function resetMap() {

  for (
    let i = 0;
    i < MAP_BINS;
    i++
  ) {

    radialDepth[i] =
      Infinity;

    radialConfidence[i] =
      0;

    scannedAngles[i] =
      0;
  }
}


resetMap();


// ==============================================================
// CANVAS SIZE
// ==============================================================

function resizeCanvas() {

  const dpr =
    Math.min(
      window.devicePixelRatio || 1,
      2
    );

  const w =
    window.innerWidth;

  const h =
    window.innerHeight;

  canvas.width =
    Math.round(
      w * dpr
    );

  canvas.height =
    Math.round(
      h * dpr
    );

  canvas.style.width =
    `${w}px`;

  canvas.style.height =
    `${h}px`;

  ctx.setTransform(
    dpr,
    0,
    0,
    dpr,
    0,
    0
  );
}


window.addEventListener(
  "resize",
  resizeCanvas
);

resizeCanvas();


// ==============================================================
// CAMERA
// ==============================================================

async function startCamera() {

  try {

    setStatus(
      "Requesting camera…"
    );

    await requestMotionPermission();


    cameraStream =
      await navigator.mediaDevices
        .getUserMedia({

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


    startCameraButton
      .classList
      .add("hidden");

    startScanButton.disabled =
      false;


    centerMessage.innerHTML =
      `
      <h1>Ready</h1>
      <p>
        Tap Start Scan, then slowly rotate and walk around the room.
        Look toward every wall.
      </p>
      `;


    setStatus(
      "Camera ready — processing stays on this device."
    );


    startMainLoop();

  }

  catch (error) {

    console.error(error);

    setStatus(
      "Could not start camera."
    );

    centerMessage.innerHTML =
      `
      <h1>Camera unavailable</h1>
      <p>
        Give Safari camera permission and reload the page.
      </p>
      `;
  }
}


// ==============================================================
// IOS SENSOR PERMISSION
// ==============================================================

async function requestMotionPermission() {

  try {

    if (
      typeof DeviceOrientationEvent !== "undefined" &&
      typeof DeviceOrientationEvent.requestPermission === "function"
    ) {

      await DeviceOrientationEvent
        .requestPermission();
    }


    if (
      typeof DeviceMotionEvent !== "undefined" &&
      typeof DeviceMotionEvent.requestPermission === "function"
    ) {

      await DeviceMotionEvent
        .requestPermission();
    }

  }

  catch (error) {

    console.warn(
      "Motion permission unavailable:",
      error
    );
  }
}


// ==============================================================
// SENSOR EVENTS
// ==============================================================

window.addEventListener(
  "deviceorientation",
  event => {

    orientation.alpha =
      event.alpha || 0;

    orientation.beta =
      event.beta || 0;

    orientation.gamma =
      event.gamma || 0;

    orientation.available =
      event.alpha !== null;
  }
);


window.addEventListener(
  "devicemotion",
  event => {

    const a =
      event.acceleration;

    if (!a) {
      return;
    }

    motion.x =
      a.x || 0;

    motion.y =
      a.y || 0;

    motion.z =
      a.z || 0;

    motion.magnitude =
      Math.sqrt(
        motion.x * motion.x +
        motion.y * motion.y +
        motion.z * motion.z
      );
  }
);


// ==============================================================
// START SCANNING
// ==============================================================

function startScan() {

  if (!cameraStream) {
    return;
  }


  scanning =
    true;

  playing =
    false;


  previousGray =
    null;

  previousFeatures =
    [];

  trackedPoints =
    [];


  resetMap();


  startScanButton
    .classList
    .add("hidden");

  finishScanButton
    .classList
    .remove("hidden");

  clearButton
    .classList
    .remove("hidden");


  progress.style.display =
    "block";


  centerMessage.innerHTML =
    `
    <h1>Scanning</h1>
    <p>
      Move slowly. Look at walls, corners and furniture.
      Turning around the full room gives the best result.
    </p>
    `;


  setStatus(
    "Scanning locally…"
  );
}


// ==============================================================
// FINISH SCANNING
// ==============================================================

function finishScan() {

  scanning =
    false;


  finalizeRoomMap();


  finishScanButton
    .classList
    .add("hidden");


  startScanButton
    .classList
    .add("hidden");


  createPlayButton();


  progress.style.display =
    "none";


  centerMessage.innerHTML =
    `
    <h1>Room Built</h1>
    <p>
      The scan has been converted into simplified game geometry.
    </p>
    `;


  setStatus(
    "Scan complete — ready to play."
  );


  drawMapPreview();
}


// ==============================================================
// MAP COMPLETION
// ==============================================================

function finalizeRoomMap() {

  /*
    Fill unobserved angular bins using neighboring measurements.

    The goal isn't scientific reconstruction.

    The goal is to create a closed playable environment.
  */


  let measured =
    0;


  for (
    let i = 0;
    i < MAP_BINS;
    i++
  ) {

    if (
      Number.isFinite(
        radialDepth[i]
      )
    ) {

      measured++;
    }
  }


  /*
    If visual tracking failed almost completely,
    create a default room instead of leaving the user
    with nothing playable.
  */

  if (measured < 12) {

    createFallbackRoom();

    return;
  }


  const copy =
    new Float32Array(
      radialDepth
    );


  for (
    let i = 0;
    i < MAP_BINS;
    i++
  ) {

    if (
      Number.isFinite(
        copy[i]
      )
    ) {

      continue;
    }


    let leftDistance =
      null;

    let rightDistance =
      null;


    for (
      let d = 1;
      d < MAP_BINS / 2;
      d++
    ) {

      const left =
        (
          i - d +
          MAP_BINS
        ) % MAP_BINS;

      if (
        Number.isFinite(
          copy[left]
        )
      ) {

        leftDistance = {
          distance: copy[left],
          steps: d
        };

        break;
      }
    }


    for (
      let d = 1;
      d < MAP_BINS / 2;
      d++
    ) {

      const right =
        (
          i + d
        ) % MAP_BINS;

      if (
        Number.isFinite(
          copy[right]
        )
      ) {

        rightDistance = {
          distance: copy[right],
          steps: d
        };

        break;
      }
    }


    if (
      leftDistance &&
      rightDistance
    ) {

      const total =
        leftDistance.steps +
        rightDistance.steps;

      const t =
        leftDistance.steps /
        total;

      radialDepth[i] =
        lerp(
          leftDistance.distance,
          rightDistance.distance,
          t
        );
    }

    else {

      radialDepth[i] =
        DEFAULT_WALL_DISTANCE;
    }
  }


  /*
    Smooth the boundary.

    Raw monocular parallax is extremely noisy.
  */

  for (
    let pass = 0;
    pass < 5;
    pass++
  ) {

    const smoothed =
      new Float32Array(
        MAP_BINS
      );


    for (
      let i = 0;
      i < MAP_BINS;
      i++
    ) {

      const a =
        radialDepth[
          (
            i - 2 +
            MAP_BINS
          ) % MAP_BINS
        ];

      const b =
        radialDepth[
          (
            i - 1 +
            MAP_BINS
          ) % MAP_BINS
        ];

      const c =
        radialDepth[i];

      const d =
        radialDepth[
          (
            i + 1
          ) % MAP_BINS
        ];

      const e =
        radialDepth[
          (
            i + 2
          ) % MAP_BINS
        ];


      smoothed[i] =
        (
          a +
          b * 2 +
          c * 3 +
          d * 2 +
          e
        ) / 9;
    }


    radialDepth.set(
      smoothed
    );
  }


  /*
    Ensure minimum playable space.
  */

  for (
    let i = 0;
    i < MAP_BINS;
    i++
  ) {

    radialDepth[i] =
      clamp(
        radialDepth[i],
        1.5,
        MAX_WALL_DISTANCE
      );
  }
}


// ==============================================================
// FALLBACK ROOM
// ==============================================================

function createFallbackRoom() {

  /*
    Creates a slightly irregular room instead of a perfect circle.
  */

  for (
    let i = 0;
    i < MAP_BINS;
    i++
  ) {

    const a =
      binToAngle(i);

    const xScale =
      Math.abs(
        Math.cos(a)
      );

    const zScale =
      Math.abs(
        Math.sin(a)
      );


    const dx =
      3.4 /
      Math.max(
        xScale,
        0.001
      );

    const dz =
      4.2 /
      Math.max(
        zScale,
        0.001
      );


    radialDepth[i] =
      Math.min(
        dx,
        dz
      );
  }
}


// ==============================================================
// FRAME PROCESSING
// ==============================================================

function processCameraFrame() {

  if (
    video.readyState <
    HTMLMediaElement.HAVE_CURRENT_DATA
  ) {

    return;
  }


  cvCtx.drawImage(
    video,
    0,
    0,
    CV_WIDTH,
    CV_HEIGHT
  );


  const image =
    cvCtx.getImageData(
      0,
      0,
      CV_WIDTH,
      CV_HEIGHT
    );


  currentGray =
    imageToGray(
      image.data
    );


  if (!previousGray) {

    previousGray =
      currentGray;

    previousFeatures =
      detectFeatures(
        currentGray
      );

    return;
  }


  const tracks =
    trackFeatures(
      previousGray,
      currentGray,
      previousFeatures
    );


  trackedPoints =
    tracks;


  updateRoomFromTracks(
    tracks
  );


  previousGray =
    currentGray;


  /*
    Detect new features every frame.

    This is simpler and more stable for our tiny resolution than
    trying to keep every track alive indefinitely.
  */

  previousFeatures =
    detectFeatures(
      currentGray
    );
}


// ==============================================================
// RGB -> GRAYSCALE
// ==============================================================

function imageToGray(data) {

  const gray =
    new Uint8Array(
      CV_WIDTH *
      CV_HEIGHT
    );


  for (
    let p = 0, i = 0;
    p < data.length;
    p += 4, i++
  ) {

    gray[i] =
      (
        data[p] * 77 +
        data[p + 1] * 150 +
        data[p + 2] * 29
      ) >> 8;
  }


  return gray;
}


// ==============================================================
// FEATURE DETECTION
// ==============================================================

function detectFeatures(gray) {

  const features = [];

  const margin = 7;

  const step = 4;


  for (
    let y = margin;
    y < CV_HEIGHT - margin;
    y += step
  ) {

    for (
      let x = margin;
      x < CV_WIDTH - margin;
      x += step
    ) {

      const i =
        y * CV_WIDTH +
        x;


      const gx =
        gray[i + 1] -
        gray[i - 1];

      const gy =
        gray[i + CV_WIDTH] -
        gray[i - CV_WIDTH];


      const g1 =
        Math.abs(gx);

      const g2 =
        Math.abs(gy);


      /*
        Corners have meaningful gradient in both directions.
      */

      const score =
        Math.min(
          g1,
          g2
        ) +
        (
          g1 +
          g2
        ) * 0.3;


      if (score < 28) {
        continue;
      }


      features.push({

        x,
        y,
        score

      });
    }
  }


  features.sort(
    (
      a,
      b
    ) =>
      b.score -
      a.score
  );


  /*
    Keep only the strongest points.

    CPU budget matters on mobile.
  */

  return features.slice(
    0,
    90
  );
}


// ==============================================================
// BLOCK MATCHING TRACKER
// ==============================================================

function trackFeatures(
  previous,
  current,
  features
) {

  const tracks = [];


  const patchRadius = 2;

  const searchRadius = 5;


  for (
    const feature of features
  ) {

    let bestScore =
      Infinity;

    let bestX =
      feature.x;

    let bestY =
      feature.y;


    for (
      let dy = -searchRadius;
      dy <= searchRadius;
      dy++
    ) {

      for (
        let dx = -searchRadius;
        dx <= searchRadius;
        dx++
      ) {

        const tx =
          feature.x +
          dx;

        const ty =
          feature.y +
          dy;


        if (
          tx < patchRadius ||
          ty < patchRadius ||
          tx >= CV_WIDTH - patchRadius ||
          ty >= CV_HEIGHT - patchRadius
        ) {

          continue;
        }


        let difference =
          0;


        for (
          let py = -patchRadius;
          py <= patchRadius;
          py++
        ) {

          for (
            let px = -patchRadius;
            px <= patchRadius;
            px++
          ) {

            const oldIndex =
              (
                feature.y + py
              ) *
              CV_WIDTH +
              (
                feature.x + px
              );


            const newIndex =
              (
                ty + py
              ) *
              CV_WIDTH +
              (
                tx + px
              );


            difference +=
              Math.abs(
                previous[
                  oldIndex
                ] -
                current[
                  newIndex
                ]
              );
          }
        }


        if (
          difference <
          bestScore
        ) {

          bestScore =
            difference;

          bestX =
            tx;

          bestY =
            ty;
        }
      }
    }


    /*
      Reject bad matches.
    */

    if (
      bestScore >
      1450
    ) {

      continue;
    }


    const dx =
      bestX -
      feature.x;

    const dy =
      bestY -
      feature.y;


    tracks.push({

      x0: feature.x,
      y0: feature.y,

      x1: bestX,
      y1: bestY,

      dx,
      dy,

      flow:
        Math.sqrt(
          dx * dx +
          dy * dy
        ),

      score:
        bestScore

    });
  }


  return tracks;
}


// ==============================================================
// DEPTH / ROOM ESTIMATION
// ==============================================================

function updateRoomFromTracks(
  tracks
) {

  if (
    tracks.length < 5
  ) {

    markViewingDirection();

    return;
  }


  /*
    Estimate dominant camera rotation as median optical flow.

    Subtracting global flow leaves something closer to parallax.

    It's crude, but significantly better than treating all pixel
    movement as depth.
  */

  const dxs =
    tracks
      .map(t => t.dx)
      .sort(
        (
          a,
          b
        ) => a - b
      );

  const dys =
    tracks
      .map(t => t.dy)
      .sort(
        (
          a,
          b
        ) => a - b
      );


  const medianDX =
    dxs[
      Math.floor(
        dxs.length / 2
      )
    ];

  const medianDY =
    dys[
      Math.floor(
        dys.length / 2
      )
    ];


  const phoneYaw =
    orientation.available
      ? orientation.alpha * DEG
      : 0;


  /*
    Approximate horizontal camera FOV.

    Typical iPhone wide camera is somewhere around this region.

    Exact intrinsics aren't exposed here.
  */

  const cameraHFOV =
    68 * DEG;


  for (
    const track of tracks
  ) {

    const residualX =
      track.dx -
      medianDX;

    const residualY =
      track.dy -
      medianDY;


    const parallax =
      Math.sqrt(
        residualX *
        residualX +
        residualY *
        residualY
      );


    /*
      No useful parallax = weak depth evidence.
    */

    if (
      parallax < 0.15
    ) {

      continue;
    }


    const normalizedX =
      (
        track.x1 /
        CV_WIDTH
      ) - 0.5;


    /*
      Horizontal angle relative to phone camera.
    */

    const localAngle =
      normalizedX *
      cameraHFOV;


    const worldAngle =
      normalizeAngle(
        phoneYaw +
        localAngle
      );


    /*
      Monocular visual depth heuristic.

      More parallax implies nearer geometry.

      This is relative depth, NOT meters.
    */

    let distance =
      5.8 /
      (
        0.8 +
        parallax
      );


    /*
      Slightly bias low-motion scans outward.

      When the phone is basically rotating in place, there is very little
      genuine translational parallax.
    */

    if (
      motion.magnitude < 0.12
    ) {

      distance +=
        1.0;
    }


    distance =
      clamp(
        distance,
        MIN_WALL_DISTANCE,
        MAX_WALL_DISTANCE
      );


    const bin =
      angleToBin(
        worldAngle
      );


    /*
      Nearby bins also receive evidence.
    */

    for (
      let offset = -2;
      offset <= 2;
      offset++
    ) {

      const target =
        (
          bin +
          offset +
          MAP_BINS
        ) %
        MAP_BINS;


      const confidence =
        1 /
        (
          1 +
          Math.abs(offset)
        );


      if (
        !Number.isFinite(
          radialDepth[target]
        )
      ) {

        radialDepth[target] =
          distance;

        radialConfidence[target] =
          confidence;
      }

      else {

        /*
          Weighted low-pass filter.

          This prevents one noisy optical-flow estimate from completely
          changing a wall.
        */

        const old =
          radialDepth[target];

        const blend =
          0.06 *
          confidence;


        radialDepth[target] =
          lerp(
            old,
            distance,
            blend
          );


        radialConfidence[target] =
          Math.min(
            1,
            radialConfidence[target] +
            0.015 *
            confidence
          );
      }


      scannedAngles[target] =
        1;
    }
  }


  markViewingDirection();
}


// ==============================================================
// COVERAGE
// ==============================================================

function markViewingDirection() {

  const yaw =
    orientation.available
      ? orientation.alpha * DEG
      : 0;


  const center =
    angleToBin(yaw);


  /*
    Mark approximately camera FOV.
  */

  const halfBins = 18;


  for (
    let i = -halfBins;
    i <= halfBins;
    i++
  ) {

    scannedAngles[
      (
        center +
        i +
        MAP_BINS
      ) %
      MAP_BINS
    ] = 1;
  }
}


function coveragePercent() {

  let count = 0;


  for (
    const value of scannedAngles
  ) {

    count +=
      value;
  }


  return Math.round(
    count /
    MAP_BINS *
    100
  );
}


// ==============================================================
// LIVE SCAN VISUALIZATION
// ==============================================================

function drawScanView() {

  const w =
    window.innerWidth;

  const h =
    window.innerHeight;


  ctx.clearRect(
    0,
    0,
    w,
    h
  );


  /*
    Tracked features.
  */

  ctx.strokeStyle =
    "rgba(255,255,255,0.7)";

  ctx.fillStyle =
    "rgba(255,255,255,0.75)";

  ctx.lineWidth =
    1;


  for (
    const track of trackedPoints
  ) {

    const x =
      track.x1 /
      CV_WIDTH *
      w;

    const y =
      track.y1 /
      CV_HEIGHT *
      h;


    ctx.beginPath();

    ctx.arc(
      x,
      y,
      2,
      0,
      TAU
    );

    ctx.fill();


    ctx.beginPath();

    ctx.moveTo(
      track.x0 /
      CV_WIDTH *
      w,

      track.y0 /
      CV_HEIGHT *
      h
    );

    ctx.lineTo(
      x,
      y
    );

    ctx.stroke();
  }


  /*
    Center reticle.
  */

  ctx.strokeStyle =
    "rgba(255,255,255,0.85)";

  ctx.beginPath();

  ctx.arc(
    w / 2,
    h / 2,
    22,
    0,
    TAU
  );

  ctx.stroke();


  /*
    Tiny radar map.
  */

  drawMiniMap(
    w - 88,
    115,
    68
  );
}


// ==============================================================
// MAP PREVIEW
// ==============================================================

function drawMapPreview() {

  const w =
    window.innerWidth;

  const h =
    window.innerHeight;


  ctx.clearRect(
    0,
    0,
    w,
    h
  );


  ctx.fillStyle =
    "rgba(0,0,0,0.58)";

  ctx.fillRect(
    0,
    0,
    w,
    h
  );


  const radius =
    Math.min(
      w,
      h
    ) * 0.33;


  const cx =
    w / 2;

  const cy =
    h / 2;


  ctx.strokeStyle =
    "white";

  ctx.lineWidth =
    2;

  ctx.beginPath();


  for (
    let i = 0;
    i <= MAP_BINS;
    i++
  ) {

    const bin =
      i % MAP_BINS;

    const angle =
      binToAngle(bin);

    const distance =
      radialDepth[bin];


    const scale =
      distance /
      MAX_WALL_DISTANCE;


    const x =
      cx +
      Math.sin(angle) *
      radius *
      scale;

    const y =
      cy -
      Math.cos(angle) *
      radius *
      scale;


    if (i === 0) {

      ctx.moveTo(
        x,
        y
      );
    }

    else {

      ctx.lineTo(
        x,
        y
      );
    }
  }


  ctx.stroke();


  ctx.fillStyle =
    "white";

  ctx.beginPath();

  ctx.arc(
    cx,
    cy,
    5,
    0,
    TAU
  );

  ctx.fill();
}


// ==============================================================
// MINI MAP
// ==============================================================

function drawMiniMap(
  cx,
  cy,
  radius
) {

  ctx.fillStyle =
    "rgba(0,0,0,0.45)";

  ctx.beginPath();

  ctx.arc(
    cx,
    cy,
    radius,
    0,
    TAU
  );

  ctx.fill();


  ctx.strokeStyle =
    "rgba(255,255,255,0.7)";

  ctx.lineWidth =
    1;


  ctx.beginPath();


  let started =
    false;


  for (
    let i = 0;
    i < MAP_BINS;
    i++
  ) {

    if (
      !Number.isFinite(
        radialDepth[i]
      )
    ) {

      continue;
    }


    const angle =
      binToAngle(i);

    const r =
      radialDepth[i] /
      MAX_WALL_DISTANCE *
      radius *
      0.86;


    const x =
      cx +
      Math.sin(angle) *
      r;

    const y =
      cy -
      Math.cos(angle) *
      r;


    if (!started) {

      ctx.moveTo(
        x,
        y
      );

      started =
        true;
    }

    else {

      ctx.lineTo(
        x,
        y
      );
    }
  }


  ctx.stroke();


  ctx.fillStyle =
    "white";

  ctx.beginPath();

  ctx.arc(
    cx,
    cy,
    3,
    0,
    TAU
  );

  ctx.fill();
}


// ==============================================================
// CREATE PLAY BUTTON
// ==============================================================

let playButton =
  null;


function createPlayButton() {

  if (playButton) {

    playButton.remove();
  }


  playButton =
    document.createElement(
      "button"
    );


  playButton.textContent =
    "PLAY ROOM";


  playButton.className =
    "primary";


  playButton.style.gridColumn =
    "1 / -1";


  document
    .querySelector("#buttons")
    .appendChild(
      playButton
    );


  playButton.addEventListener(
    "click",
    startGame
  );
}


// ==============================================================
// START GAME
// ==============================================================

function startGame() {

  playing =
    true;

  scanning =
    false;


  /*
    Hide camera.

    The game is now fully generated locally.
  */

  video.style.display =
    "none";


  centerMessage.classList.add(
    "hidden"
  );


  progress.style.display =
    "none";


  startScanButton.classList.add(
    "hidden"
  );

  finishScanButton.classList.add(
    "hidden"
  );

  clearButton.classList.add(
    "hidden"
  );


  if (playButton) {

    playButton.remove();

    playButton =
      null;
  }


  status.textContent =
    "PLAY MODE";


  player.x =
    0;

  player.z =
    0;


  /*
    Face approximately the same direction as the phone was facing
    at the end of the scan.
  */

  player.yaw =
    orientation.available
      ? orientation.alpha * DEG
      : 0;


  createJoysticks();
}


// ==============================================================
// ROOM COLLISION
// ==============================================================

function getBoundaryDistance(
  worldAngle
) {

  const exact =
    normalizeAngle(
      worldAngle
    ) /
    TAU *
    MAP_BINS;


  const a =
    Math.floor(
      exact
    ) % MAP_BINS;

  const b =
    (
      a + 1
    ) % MAP_BINS;


  const t =
    exact -
    Math.floor(
      exact
    );


  return lerp(
    radialDepth[a],
    radialDepth[b],
    t
  );
}


function pointInsideRoom(
  x,
  z,
  margin = 0
) {

  const distance =
    Math.sqrt(
      x * x +
      z * z
    );


  const angle =
    Math.atan2(
      x,
      z
    );


  const boundary =
    getBoundaryDistance(
      angle
    );


  return (
    distance <
    boundary -
    margin
  );
}


// ==============================================================
// PLAYER MOVEMENT
// ==============================================================

function updatePlayer(
  dt
) {

  /*
    Left joystick:

      y = forward/back
      x = strafe
  */

  const forward =
    -moveStick.y;

  const strafe =
    moveStick.x;


  const sin =
    Math.sin(
      player.yaw
    );

  const cos =
    Math.cos(
      player.yaw
    );


  const dx =
    (
      sin *
      forward +
      cos *
      strafe
    ) *
    MOVE_SPEED *
    dt;


  const dz =
    (
      cos *
      forward -
      sin *
      strafe
    ) *
    MOVE_SPEED *
    dt;


  /*
    Separate axis collision gives a basic wall-sliding effect.
  */

  const testX =
    player.x +
    dx;


  if (
    pointInsideRoom(
      testX,
      player.z,
      PLAYER_RADIUS
    )
  ) {

    player.x =
      testX;
  }


  const testZ =
    player.z +
    dz;


  if (
    pointInsideRoom(
      player.x,
      testZ,
      PLAYER_RADIUS
    )
  ) {

    player.z =
      testZ;
  }


  /*
    Right joystick.
  */

  player.yaw +=
    lookStick.x *
    TURN_SPEED *
    dt;


  player.pitch +=
    lookStick.y *
    1.2 *
    dt;


  player.pitch =
    clamp(
      player.pitch,
      -0.55,
      0.55
    );
}


// ==============================================================
// RAY CAST
// ==============================================================

function rayDistance(
  angle
) {

  /*
    We're not intersecting polygon segments.

    Instead, we march through the radial room representation.

    That's cheap and handles arbitrary scan shapes.
  */


  const step =
    0.045;


  const sin =
    Math.sin(
      angle
    );

  const cos =
    Math.cos(
      angle
    );


  for (
    let d = 0.05;
    d < MAX_RAY_DISTANCE;
    d += step
  ) {

    const x =
      player.x +
      sin * d;

    const z =
      player.z +
      cos * d;


    if (
      !pointInsideRoom(
        x,
        z,
        0
      )
    ) {

      return d;
    }
  }


  return MAX_RAY_DISTANCE;
}


// ==============================================================
// FIRST PERSON RENDERER
// ==============================================================

function renderGame() {

  const w =
    window.innerWidth;

  const h =
    window.innerHeight;


  /*
    SKY
  */

  ctx.fillStyle =
    "#17191d";

  ctx.fillRect(
    0,
    0,
    w,
    h / 2
  );


  /*
    FLOOR
  */

  ctx.fillStyle =
    "#292929";

  ctx.fillRect(
    0,
    h / 2,
    w,
    h / 2
  );


  /*
    Horizon pitch.
  */

  const horizon =
    h / 2 +
    player.pitch *
    h *
    0.45;


  /*
    Number of rays.

    Don't render one ray per physical display pixel on an iPhone.
  */

  const columns =
    Math.min(
      220,
      Math.floor(
        w / 2
      )
    );


  const columnWidth =
    w /
    columns;


  for (
    let column = 0;
    column < columns;
    column++
  ) {

    const t =
      column /
      (
        columns - 1
      );


    const rayOffset =
      (
        t - 0.5
      ) *
      FOV;


    const rayAngle =
      player.yaw +
      rayOffset;


    let distance =
      rayDistance(
        rayAngle
      );


    /*
      Remove fisheye distortion.
    */

    distance *=
      Math.cos(
        rayOffset
      );


    distance =
      Math.max(
        distance,
        0.05
      );


    const wallHeight =
      Math.min(
        h * 2.2,
        h /
        distance *
        1.55
      );


    const top =
      horizon -
      wallHeight /
      2;


    /*
      Distance shading.

      No texture needed.
    */

    const brightness =
      Math.round(
        clamp(
          225 -
          distance * 22,
          55,
          210
        )
      );


    ctx.fillStyle =
      `rgb(${brightness},${brightness},${brightness})`;


    ctx.fillRect(
      column *
      columnWidth,
      top,
      columnWidth + 1,
      wallHeight
    );
  }


  drawGameMiniMap();

  drawCrosshair();
}


// ==============================================================
// GAME MINIMAP
// ==============================================================

function drawGameMiniMap() {

  const size =
    108;

  const cx =
    68;

  const cy =
    88;

  const radius =
    54;


  ctx.fillStyle =
    "rgba(0,0,0,0.50)";


  ctx.beginPath();

  ctx.arc(
    cx,
    cy,
    radius,
    0,
    TAU
  );

  ctx.fill();


  ctx.strokeStyle =
    "rgba(255,255,255,0.75)";

  ctx.lineWidth =
    1;


  ctx.beginPath();


  for (
    let i = 0;
    i <= MAP_BINS;
    i++
  ) {

    const bin =
      i % MAP_BINS;

    const angle =
      binToAngle(bin);

    const distance =
      radialDepth[bin];


    const r =
      distance /
      MAX_WALL_DISTANCE *
      radius *
      0.82;


    const x =
      cx +
      Math.sin(angle) *
      r;

    const y =
      cy -
      Math.cos(angle) *
      r;


    if (i === 0) {

      ctx.moveTo(
        x,
        y
      );
    }

    else {

      ctx.lineTo(
        x,
        y
      );
    }
  }


  ctx.stroke();


  /*
    Player position.
  */

  const scale =
    radius *
    0.82 /
    MAX_WALL_DISTANCE;


  const px =
    cx +
    player.x *
    scale;

  const py =
    cy -
    player.z *
    scale;


  ctx.fillStyle =
    "white";


  ctx.beginPath();

  ctx.arc(
    px,
    py,
    4,
    0,
    TAU
  );

  ctx.fill();


  /*
    Facing direction.
  */

  ctx.beginPath();

  ctx.moveTo(
    px,
    py
  );

  ctx.lineTo(
    px +
    Math.sin(
      player.yaw
    ) * 15,

    py -
    Math.cos(
      player.yaw
    ) * 15
  );

  ctx.stroke();
}


// ==============================================================
// CROSSHAIR
// ==============================================================

function drawCrosshair() {

  const x =
    window.innerWidth /
    2;

  const y =
    window.innerHeight /
    2;


  ctx.strokeStyle =
    "rgba(255,255,255,0.55)";

  ctx.lineWidth =
    1;


  ctx.beginPath();

  ctx.moveTo(
    x - 5,
    y
  );

  ctx.lineTo(
    x + 5,
    y
  );


  ctx.moveTo(
    x,
    y - 5
  );

  ctx.lineTo(
    x,
    y + 5
  );


  ctx.stroke();
}


// ==============================================================
// JOYSTICKS
// ==============================================================

let joystickLayer =
  null;


function createJoysticks() {

  if (joystickLayer) {
    return;
  }


  joystickLayer =
    document.createElement(
      "div"
    );


  joystickLayer.style.position =
    "fixed";

  joystickLayer.style.inset =
    "0";

  joystickLayer.style.pointerEvents =
    "none";

  joystickLayer.style.zIndex =
    "999";


  const left =
    createJoystickElement(
      "left"
    );

  const right =
    createJoystickElement(
      "right"
    );


  joystickLayer.append(
    left,
    right
  );


  document.body.appendChild(
    joystickLayer
  );


  setupJoystick(
    left,
    moveStick
  );

  setupJoystick(
    right,
    lookStick
  );
}


function createJoystickElement(
  side
) {

  const base =
    document.createElement(
      "div"
    );


  base.className =
    "virtualJoystick";


  Object.assign(
    base.style,
    {

      position:
        "absolute",

      width:
        "132px",

      height:
        "132px",

      bottom:
        "max(28px, env(safe-area-inset-bottom))",

      borderRadius:
        "50%",

      border:
        "1px solid rgba(255,255,255,.32)",

      background:
        "rgba(255,255,255,.07)",

      backdropFilter:
        "blur(4px)",

      WebkitBackdropFilter:
        "blur(4px)",

      pointerEvents:
        "auto",

      touchAction:
        "none",

      userSelect:
        "none"

    }
  );


  if (
    side === "left"
  ) {

    base.style.left =
      "22px";
  }

  else {

    base.style.right =
      "22px";
  }


  const knob =
    document.createElement(
      "div"
    );


  knob.className =
    "joystickKnob";


  Object.assign(
    knob.style,
    {

      position:
        "absolute",

      width:
        "54px",

      height:
        "54px",

      left:
        "39px",

      top:
        "39px",

      borderRadius:
        "50%",

      background:
        "rgba(255,255,255,.65)",

      boxShadow:
        "0 2px 14px rgba(0,0,0,.25)",

      pointerEvents:
        "none"

    }
  );


  base.appendChild(
    knob
  );


  return base;
}


function setupJoystick(
  element,
  state
) {

  const knob =
    element.querySelector(
      ".joystickKnob"
    );


  function update(
    clientX,
    clientY
  ) {

    const rect =
      element.getBoundingClientRect();


    const cx =
      rect.left +
      rect.width /
      2;

    const cy =
      rect.top +
      rect.height /
      2;


    let dx =
      clientX -
      cx;

    let dy =
      clientY -
      cy;


    const max =
      rect.width *
      0.33;


    const length =
      Math.sqrt(
        dx * dx +
        dy * dy
      );


    if (
      length > max
    ) {

      dx =
        dx /
        length *
        max;

      dy =
        dy /
        length *
        max;
    }


    state.x =
      dx /
      max;

    state.y =
      dy /
      max;


    knob.style.transform =
      `translate(${dx}px, ${dy}px)`;
  }


  function reset() {

    state.x =
      0;

    state.y =
      0;

    state.active =
      false;

    state.pointerId =
      null;


    knob.style.transform =
      "translate(0px, 0px)";
  }


  element.addEventListener(
    "pointerdown",
    event => {

      state.active =
        true;

      state.pointerId =
        event.pointerId;


      element.setPointerCapture(
        event.pointerId
      );


      update(
        event.clientX,
        event.clientY
      );
    }
  );


  element.addEventListener(
    "pointermove",
    event => {

      if (
        !state.active ||
        event.pointerId !==
        state.pointerId
      ) {

        return;
      }


      update(
        event.clientX,
        event.clientY
      );
    }
  );


  element.addEventListener(
    "pointerup",
    event => {

      if (
        event.pointerId ===
        state.pointerId
      ) {

        reset();
      }
    }
  );


  element.addEventListener(
    "pointercancel",
    reset
  );
}


// ==============================================================
// DEBUG
// ==============================================================

function updateDebug() {

  if (!debug) {
    return;
  }


  debug.textContent =
`mode: ${playing ? "PLAY" : scanning ? "SCAN" : "IDLE"}
tracked features: ${trackedPoints.length}
coverage: ${coveragePercent()}%

orientation:
alpha ${orientation.alpha.toFixed(1)}
beta  ${orientation.beta.toFixed(1)}
gamma ${orientation.gamma.toFixed(1)}

player:
x ${player.x.toFixed(2)}
z ${player.z.toFixed(2)}
yaw ${(player.yaw / DEG).toFixed(0)}°`;
}


// ==============================================================
// MAIN LOOP
// ==============================================================

function startMainLoop() {

  if (animationFrame) {
    return;
  }


  function frame(now) {

    const dt =
      Math.min(
        (
          now -
          lastTime
        ) /
        1000,

        0.05
      );


    lastTime =
      now;


    if (scanning) {

      /*
        Run computer vision about 6 times / second.

        Raycasting/rendering remains much smoother.
      */

      if (
        now -
        lastCVTime >
        165
      ) {

        processCameraFrame();

        lastCVTime =
          now;
      }


      drawScanView();


      const coverage =
        coveragePercent();


      progressFill.style.width =
        `${coverage}%`;


      setStatus(
        `Scanning — ${coverage}% room coverage`
      );
    }


    else if (playing) {

      updatePlayer(
        dt
      );

      renderGame();
    }


    updateDebug();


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


// ==============================================================
// CLEAR / RESTART
// ==============================================================

function clearEverything() {

  scanning =
    false;

  playing =
    false;


  resetMap();


  previousGray =
    null;

  previousFeatures =
    [];

  trackedPoints =
    [];


  player.x =
    0;

  player.z =
    0;


  video.style.display =
    "block";


  ctx.clearRect(
    0,
    0,
    window.innerWidth,
    window.innerHeight
  );


  if (joystickLayer) {

    joystickLayer.remove();

    joystickLayer =
      null;
  }


  if (playButton) {

    playButton.remove();

    playButton =
      null;
  }


  startScanButton
    .classList
    .remove("hidden");

  finishScanButton
    .classList
    .add("hidden");

  clearButton
    .classList
    .add("hidden");

  centerMessage
    .classList
    .remove("hidden");


  centerMessage.innerHTML =
    `
    <h1>Ready to Scan</h1>
    <p>
      Tap Start Scan and slowly look around the room.
    </p>
    `;


  progress.style.display =
    "none";

  progressFill.style.width =
    "0%";


  setStatus(
    "Ready."
  );
}


// ==============================================================
// BUTTON EVENTS
// ==============================================================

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
  clearEverything
);


// ==============================================================
// PREVENT LONG-PRESS UI DURING GAME
// ==============================================================

document.addEventListener(
  "contextmenu",
  event => {

    event.preventDefault();
  }
);


// ==============================================================
// INITIAL STATUS
// ==============================================================

setStatus(
  "Ready — tap Start Camera"
);
