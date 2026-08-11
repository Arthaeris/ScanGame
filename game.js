"use strict";

/*
  ==============================================================
  LOCAL ROOM SCANNER + TEXTURED FIRST-PERSON GAME
  ==============================================================

  Requires only:

      index.html
      game.js

  NO external libraries.
  NO uploads.
  NO fetch().
  NO WebSocket.
  NO analytics.

  Everything captured during scanning remains in browser memory.

  WHAT THIS VERSION DOES
  ----------------------

  CAMERA
    ↓
  low-resolution frames
    ↓
  ┌────────────────────────────────────┐
  │ feature tracking                   │
  │ approximate visual parallax        │
  │ horizontal room shape              │
  │ approximate vertical geometry      │
  │ ceiling-height variation           │
  │ local downscaled keyframes         │
  │ panoramic appearance accumulation  │
  │ color estimation                   │
  │ brightness / lighting estimation   │
  └────────────────────────────────────┘
    ↓
  FINISH SCAN
    ↓
  CAMERA HARDWARE STOPPED
    ↓
  local playable room
    ↓
  left joystick  = movement
  right joystick = looking

  IMPORTANT
  ---------

  This is still monocular visual reconstruction.

  Safari does not give a normal webpage direct access to the
  iPhone LiDAR reconstruction, so geometry is approximate.

  The goal here is:

      recognizable + playable

  rather than:

      architectural / survey-grade accuracy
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

const buttonsContainer =
  document.querySelector("#buttons");


const ctx =
  canvas.getContext(
    "2d",
    {
      alpha: true
    }
  );


// ==============================================================
// BASIC CONSTANTS
// ==============================================================

const TAU =
  Math.PI * 2;

const DEG =
  Math.PI / 180;


// ==============================================================
// COMPUTER VISION RESOLUTION
// ==============================================================

/*
  Feature tracking resolution.

  Deliberately low because we're doing everything in JavaScript
  on the phone.
*/

const CV_WIDTH = 144;
const CV_HEIGHT = 108;


/*
  Tiny keyframes.

  These are NOT full camera photos.

  96 × 72 × RGBA ≈ 27 KB each.

  Even 32 keyframes are still below ~1 MB of raw pixel data.
*/

const KEYFRAME_WIDTH = 96;
const KEYFRAME_HEIGHT = 72;

const MAX_KEYFRAMES = 32;

const KEYFRAME_INTERVAL = 800;


// ==============================================================
// PANORAMA / APPEARANCE ATLAS
// ==============================================================

/*
  We build a tiny spherical-ish appearance map.

  Horizontal = yaw around the user.
  Vertical   = looking down → looking up.

  180 × 72 is intentionally tiny.

  The game later samples this instead of needing to keep
  full-resolution images.
*/

const ATLAS_WIDTH = 180;
const ATLAS_HEIGHT = 72;

const atlasR =
  new Float32Array(
    ATLAS_WIDTH *
    ATLAS_HEIGHT
  );

const atlasG =
  new Float32Array(
    ATLAS_WIDTH *
    ATLAS_HEIGHT
  );

const atlasB =
  new Float32Array(
    ATLAS_WIDTH *
    ATLAS_HEIGHT
  );

const atlasWeight =
  new Float32Array(
    ATLAS_WIDTH *
    ATLAS_HEIGHT
  );


// ==============================================================
// ROOM GEOMETRY
// ==============================================================

/*
  Horizontal angular slices.

  180 = one bin every 2 degrees.
*/

const MAP_BINS = 180;


/*
  Approximate wall distance around the player.
*/

const wallDepth =
  new Float32Array(
    MAP_BINS
  );

const wallConfidence =
  new Float32Array(
    MAP_BINS
  );


/*
  Approximate ceiling height for each direction.

  This allows things such as:

       __________
      /          \
     /            \

  to appear as varying ceiling silhouettes rather than having
  one constant ceiling height everywhere.
*/

const ceilingHeight =
  new Float32Array(
    MAP_BINS
  );

const ceilingConfidence =
  new Float32Array(
    MAP_BINS
  );


/*
  Floor estimates.

  Usually these should converge near zero.
*/

const floorHeight =
  new Float32Array(
    MAP_BINS
  );

const floorConfidence =
  new Float32Array(
    MAP_BINS
  );


const scannedAngles =
  new Uint8Array(
    MAP_BINS
  );


// ==============================================================
// APPROXIMATE SCALE
// ==============================================================

const EYE_HEIGHT = 1.62;

const DEFAULT_CEILING_HEIGHT = 2.55;

const MIN_CEILING_HEIGHT = 1.75;
const MAX_CEILING_HEIGHT = 5.0;

const MIN_WALL_DISTANCE = 1.2;
const MAX_WALL_DISTANCE = 8.0;

const DEFAULT_WALL_DISTANCE = 4.0;


// ==============================================================
// CAMERA FOV ESTIMATES
// ==============================================================

/*
  Exact camera intrinsics aren't exposed through getUserMedia().

  These values are intentionally approximate.
*/

const CAMERA_HFOV =
  68 * DEG;

const CAMERA_VFOV =
  52 * DEG;


// ==============================================================
// GAME CONSTANTS
// ==============================================================

const PLAYER_RADIUS = 0.22;

const MOVE_SPEED = 2.15;

const TURN_SPEED = 2.25;

const GAME_HFOV =
  72 * DEG;

const GAME_VFOV =
  55 * DEG;

const MAX_RAY_DISTANCE = 12;

const RAY_STEP = 0.04;


// ==============================================================
// APP STATE
// ==============================================================

let cameraStream = null;

let scanning = false;

let playing = false;

let animationFrame = null;

let lastFrameTime =
  performance.now();

let lastCVTime = 0;

let lastKeyframeTime = 0;

let playButton = null;

let scanBaseYaw = 0;
let scanBasePitch = 0;


/*
  Captured tiny local keyframes.
*/

const keyframes = [];


// ==============================================================
// DEVICE ORIENTATION
// ==============================================================

const orientation = {

  alpha: 0,
  beta: 0,
  gamma: 0,

  available: false

};


// ==============================================================
// DEVICE MOTION
// ==============================================================

const motion = {

  x: 0,
  y: 0,
  z: 0,

  magnitude: 0

};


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
// JOYSTICKS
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


let joystickLayer = null;


// ==============================================================
// LIGHTING ANALYSIS
// ==============================================================

const lighting = {

  averageBrightness: 0.5,

  brightestYaw: 0,

  brightestValue: 0.5,

  warmth: 0

};


// ==============================================================
// VISION BUFFERS
// ==============================================================

const cvCanvas =
  document.createElement(
    "canvas"
  );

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


const keyframeCanvas =
  document.createElement(
    "canvas"
  );

keyframeCanvas.width =
  KEYFRAME_WIDTH;

keyframeCanvas.height =
  KEYFRAME_HEIGHT;


const keyframeCtx =
  keyframeCanvas.getContext(
    "2d",
    {
      willReadFrequently: true
    }
  );


let previousGray = null;

let currentGray = null;

let previousFeatures = [];

let trackedPoints = [];


// ==============================================================
// HELPERS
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
    (
      b - a
    ) * t
  );
}


function normalizeAngle(
  angle
) {

  angle %= TAU;

  if (
    angle < 0
  ) {

    angle += TAU;
  }

  return angle;
}


function angleToBin(
  angle
) {

  return (
    Math.floor(
      normalizeAngle(angle) /
      TAU *
      MAP_BINS
    ) %
    MAP_BINS
  );
}


function binToAngle(
  bin
) {

  return (
    bin /
    MAP_BINS *
    TAU
  );
}


function setStatus(
  message
) {

  status.textContent =
    message;
}


function median(
  values
) {

  if (
    values.length === 0
  ) {

    return 0;
  }


  values.sort(
    (
      a,
      b
    ) => a - b
  );


  return values[
    Math.floor(
      values.length /
      2
    )
  ];
}


// ==============================================================
// ORIENTATION HELPERS
// ==============================================================

/*
  alpha is treated as yaw.

  beta handling on mobile isn't perfect because browser orientation
  conventions vary.

  We therefore use RELATIVE pitch from the moment scanning starts.

  The assumption is:

      phone roughly facing forward
      when Start Scan is tapped

  Looking upward/downward after that creates relative pitch.
*/

function currentYaw() {

  if (
    !orientation.available
  ) {

    return 0;
  }


  return normalizeAngle(
    orientation.alpha *
    DEG
  );
}


function currentRelativePitch() {

  if (
    !orientation.available
  ) {

    return 0;
  }


  let difference =
    (
      orientation.beta -
      scanBasePitch
    ) *
    DEG;


  /*
    Keep it sane.

    We don't need to distinguish the phone being completely upside down.
  */

  return clamp(
    difference,
    -80 * DEG,
    80 * DEG
  );
}


// ==============================================================
// RESET ROOM DATA
// ==============================================================

function resetRoom() {

  keyframes.length =
    0;


  previousGray =
    null;

  currentGray =
    null;

  previousFeatures =
    [];

  trackedPoints =
    [];


  atlasR.fill(0);
  atlasG.fill(0);
  atlasB.fill(0);
  atlasWeight.fill(0);


  for (
    let i = 0;
    i < MAP_BINS;
    i++
  ) {

    wallDepth[i] =
      Infinity;

    wallConfidence[i] =
      0;


    ceilingHeight[i] =
      NaN;

    ceilingConfidence[i] =
      0;


    floorHeight[i] =
      NaN;

    floorConfidence[i] =
      0;


    scannedAngles[i] =
      0;
  }


  lighting.averageBrightness =
    0.5;

  lighting.brightestYaw =
    0;

  lighting.brightestValue =
    0.5;

  lighting.warmth =
    0;
}


resetRoom();


// ==============================================================
// CANVAS SIZE
// ==============================================================

function resizeCanvas() {

  const dpr =
    Math.min(
      window.devicePixelRatio || 1,
      2
    );


  const width =
    window.innerWidth;

  const height =
    window.innerHeight;


  canvas.width =
    Math.round(
      width *
      dpr
    );

  canvas.height =
    Math.round(
      height *
      dpr
    );


  canvas.style.width =
    `${width}px`;

  canvas.style.height =
    `${height}px`;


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
// IOS SENSOR PERMISSION
// ==============================================================

async function requestMotionPermission() {

  try {

    if (
      typeof DeviceOrientationEvent !==
        "undefined" &&
      typeof DeviceOrientationEvent
        .requestPermission ===
        "function"
    ) {

      await DeviceOrientationEvent
        .requestPermission();
    }


    if (
      typeof DeviceMotionEvent !==
        "undefined" &&
      typeof DeviceMotionEvent
        .requestPermission ===
        "function"
    ) {

      await DeviceMotionEvent
        .requestPermission();
    }

  }

  catch (
    error
  ) {

    console.warn(
      "Motion/orientation permission unavailable:",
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


    if (
      !a
    ) {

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
        motion.x *
        motion.x +

        motion.y *
        motion.y +

        motion.z *
        motion.z
      );
  }
);


// ==============================================================
// START CAMERA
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
              ideal:
                "environment"
            },

            width: {
              ideal:
                1920
            },

            height: {
              ideal:
                1080
            }

          }

        });


    video.srcObject =
      cameraStream;


    await video.play();


    video.style.display =
      "block";


    startCameraButton
      .classList
      .add(
        "hidden"
      );


    startScanButton.disabled =
      false;


    centerMessage.innerHTML =
      `
      <h1>Ready</h1>
      <p>
        Start scanning, then slowly look around the room.
        Look at the floor, walls and ceiling too.
      </p>
      `;


    setStatus(
      "Camera ready — everything stays local."
    );


    startMainLoop();

  }

  catch (
    error
  ) {

    console.error(
      error
    );


    setStatus(
      "Could not start camera."
    );


    centerMessage.innerHTML =
      `
      <h1>Camera unavailable</h1>
      <p>
        Allow camera access in Safari and reload the page.
      </p>
      `;
  }
}


// ==============================================================
// FULL CAMERA SHUTDOWN
// ==============================================================

function stopCameraCompletely() {

  if (
    cameraStream
  ) {

    for (
      const track of
      cameraStream.getTracks()
    ) {

      track.stop();
    }
  }


  cameraStream =
    null;


  video.pause();

  video.srcObject =
    null;

  video.removeAttribute(
    "src"
  );

  video.load();

  video.style.display =
    "none";


  console.info(
    "Camera MediaStream fully stopped."
  );
}


// ==============================================================
// START SCAN
// ==============================================================

function startScan() {

  if (
    !cameraStream
  ) {

    return;
  }


  resetRoom();


  scanning =
    true;

  playing =
    false;


  scanBaseYaw =
    currentYaw();

  scanBasePitch =
    orientation.beta || 0;


  lastCVTime =
    0;

  lastKeyframeTime =
    0;


  startScanButton
    .classList
    .add(
      "hidden"
    );


  finishScanButton
    .classList
    .remove(
      "hidden"
    );


  clearButton
    .classList
    .remove(
      "hidden"
    );


  progress.style.display =
    "block";


  progressFill.style.width =
    "0%";


  centerMessage.classList
    .remove(
      "hidden"
    );


  centerMessage.innerHTML =
    `
    <h1>Scanning</h1>
    <p>
      Walk slowly. Look at every wall, then tilt toward the
      floor and ceiling. Sideways movement helps estimate depth.
    </p>
    `;


  setStatus(
    "Scanning locally…"
  );
}


// ==============================================================
// FINISH SCAN
// ==============================================================

function finishScan() {

  if (
    !scanning
  ) {

    return;
  }


  scanning =
    false;


  /*
    IMPORTANT:

    Stop camera hardware FIRST.

    Geometry processing after this point only uses local data
    already captured into memory.
  */

  stopCameraCompletely();


  setStatus(
    "Camera OFF — building room locally…"
  );


  finalizeRoomGeometry();

  finalizeAppearanceAtlas();

  analyzeLighting();


  finishScanButton
    .classList
    .add(
      "hidden"
    );


  startScanButton
    .classList
    .add(
      "hidden"
    );


  clearButton
    .classList
    .remove(
      "hidden"
    );


  progress.style.display =
    "none";


  centerMessage.innerHTML =
    `
    <h1>Room Built</h1>
    <p>
      Camera stopped. Colors, lighting and approximate geometry
      were generated from the local scan.
    </p>
    `;


  createPlayButton();


  setStatus(
    `Camera OFF — ${keyframes.length} tiny local keyframes retained`
  );


  drawMapPreview();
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


  /*
    Add the camera's appearance into our tiny panoramic atlas.
  */

  accumulateAppearance(
    image
  );


  currentGray =
    imageToGray(
      image.data
    );


  if (
    !previousGray
  ) {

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


  updateGeometryFromTracks(
    tracks
  );


  previousGray =
    currentGray;


  previousFeatures =
    detectFeatures(
      currentGray
    );
}


// ==============================================================
// KEYFRAME CAPTURE
// ==============================================================

function captureKeyframe(
  now
) {

  if (
    keyframes.length >=
    MAX_KEYFRAMES
  ) {

    return;
  }


  if (
    now -
    lastKeyframeTime <
    KEYFRAME_INTERVAL
  ) {

    return;
  }


  if (
    video.readyState <
    HTMLMediaElement.HAVE_CURRENT_DATA
  ) {

    return;
  }


  keyframeCtx.drawImage(
    video,
    0,
    0,
    KEYFRAME_WIDTH,
    KEYFRAME_HEIGHT
  );


  const image =
    keyframeCtx.getImageData(
      0,
      0,
      KEYFRAME_WIDTH,
      KEYFRAME_HEIGHT
    );


  keyframes.push({

    yaw:
      currentYaw(),

    pitch:
      currentRelativePitch(),

    width:
      KEYFRAME_WIDTH,

    height:
      KEYFRAME_HEIGHT,

    pixels:
      new Uint8ClampedArray(
        image.data
      )

  });


  lastKeyframeTime =
    now;
}


// ==============================================================
// RGB -> GRAYSCALE
// ==============================================================

function imageToGray(
  data
) {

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
        data[p] *
        77 +

        data[p + 1] *
        150 +

        data[p + 2] *
        29
      ) >> 8;
  }


  return gray;
}


// ==============================================================
// FEATURE DETECTOR
// ==============================================================

function detectFeatures(
  gray
) {

  const features =
    [];


  const margin =
    7;

  const step =
    4;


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
        y *
        CV_WIDTH +
        x;


      const gx =
        gray[
          i + 1
        ] -
        gray[
          i - 1
        ];


      const gy =
        gray[
          i + CV_WIDTH
        ] -
        gray[
          i - CV_WIDTH
        ];


      const absX =
        Math.abs(
          gx
        );

      const absY =
        Math.abs(
          gy
        );


      /*
        Prefer corner-like areas with useful detail
        in both directions.
      */

      const score =
        Math.min(
          absX,
          absY
        ) +

        (
          absX +
          absY
        ) *
        0.32;


      if (
        score <
        27
      ) {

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


  return features.slice(
    0,
    100
  );
}


// ==============================================================
// BLOCK-MATCH FEATURE TRACKING
// ==============================================================

function trackFeatures(
  previous,
  current,
  features
) {

  const tracks =
    [];


  const patchRadius =
    2;

  const searchRadius =
    5;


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

        const targetX =
          feature.x +
          dx;

        const targetY =
          feature.y +
          dy;


        if (
          targetX <
          patchRadius ||

          targetY <
          patchRadius ||

          targetX >=
          CV_WIDTH -
          patchRadius ||

          targetY >=
          CV_HEIGHT -
          patchRadius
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
                feature.y +
                py
              ) *
              CV_WIDTH +

              (
                feature.x +
                px
              );


            const newIndex =
              (
                targetY +
                py
              ) *
              CV_WIDTH +

              (
                targetX +
                px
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
            targetX;

          bestY =
            targetY;
        }
      }
    }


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

      x0:
        feature.x,

      y0:
        feature.y,

      x1:
        bestX,

      y1:
        bestY,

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
// GEOMETRY ESTIMATION
// ==============================================================

function updateGeometryFromTracks(
  tracks
) {

  markViewingDirection();


  if (
    tracks.length <
    5
  ) {

    return;
  }


  /*
    Median motion ≈ global image motion caused mostly by
    camera rotation.

    Residual motion ≈ rough parallax evidence.
  */

  const dxValues =
    tracks.map(
      track =>
        track.dx
    );


  const dyValues =
    tracks.map(
      track =>
        track.dy
    );


  const medianDX =
    median(
      dxValues
    );


  const medianDY =
    median(
      dyValues
    );


  const phoneYaw =
    currentYaw();


  const phonePitch =
    currentRelativePitch();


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


    if (
      parallax <
      0.12
    ) {

      continue;
    }


    const normalizedX =
      (
        track.x1 /
        CV_WIDTH
      ) -
      0.5;


    const normalizedY =
      (
        track.y1 /
        CV_HEIGHT
      ) -
      0.5;


    const localYaw =
      normalizedX *
      CAMERA_HFOV;


    /*
      Screen Y grows downward.

      Negative normalized Y therefore means looking upward.
    */

    const localPitch =
      -normalizedY *
      CAMERA_VFOV;


    const worldYaw =
      normalizeAngle(
        phoneYaw +
        localYaw
      );


    const worldPitch =
      clamp(
        phonePitch +
        localPitch,
        -85 * DEG,
        85 * DEG
      );


    /*
      Relative monocular depth.

      Stronger parallax → likely nearer.
    */

    let distance =
      6.1 /
      (
        0.78 +
        parallax
      );


    /*
      Pure rotation produces very weak real depth.

      When translational device acceleration is tiny,
      be conservative.
    */

    if (
      motion.magnitude <
      0.10
    ) {

      distance +=
        0.75;
    }


    distance =
      clamp(
        distance,
        MIN_WALL_DISTANCE,
        MAX_WALL_DISTANCE
      );


    const bin =
      angleToBin(
        worldYaw
      );


    /*
      Convert angular observation into an approximate
      vertical world coordinate.
    */

    const observedY =
      EYE_HEIGHT +
      Math.tan(
        worldPitch
      ) *
      distance;


    /*
      Near-horizontal observations contribute mostly
      to wall depth.
    */

    if (
      Math.abs(
        worldPitch
      ) <
      24 * DEG
    ) {

      integrateWallDepth(
        bin,
        distance,
        parallax
      );
    }


    /*
      Upward-looking points give possible ceiling samples.

      We require them to be comfortably above eye height.
    */

    if (
      worldPitch >
      11 * DEG &&
      observedY >
      EYE_HEIGHT +
      0.25
    ) {

      integrateCeilingHeight(
        bin,
        observedY,
        parallax
      );
    }


    /*
      Downward-looking points give possible floor samples.
    */

    if (
      worldPitch <
      -12 * DEG &&
      observedY <
      EYE_HEIGHT -
      0.45
    ) {

      integrateFloorHeight(
        bin,
        observedY,
        parallax
      );
    }
  }
}


// ==============================================================
// WALL DEPTH INTEGRATION
// ==============================================================

function integrateWallDepth(
  bin,
  distance,
  strength
) {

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


    const neighborhoodWeight =
      1 /
      (
        1 +
        Math.abs(
          offset
        )
      );


    const confidence =
      clamp(
        strength /
        4,
        0.05,
        1
      ) *
      neighborhoodWeight;


    if (
      !Number.isFinite(
        wallDepth[
          target
        ]
      )
    ) {

      wallDepth[target] =
        distance;
    }

    else {

      const blend =
        0.045 +
        confidence *
        0.075;


      wallDepth[target] =
        lerp(
          wallDepth[target],
          distance,
          blend
        );
    }


    wallConfidence[target] =
      clamp(
        wallConfidence[target] +
        confidence *
        0.025,
        0,
        1
      );
  }
}


// ==============================================================
// CEILING INTEGRATION
// ==============================================================

function integrateCeilingHeight(
  bin,
  height,
  strength
) {

  height =
    clamp(
      height,
      MIN_CEILING_HEIGHT,
      MAX_CEILING_HEIGHT
    );


  for (
    let offset = -3;
    offset <= 3;
    offset++
  ) {

    const target =
      (
        bin +
        offset +
        MAP_BINS
      ) %
      MAP_BINS;


    const weight =
      1 /
      (
        1 +
        Math.abs(
          offset
        )
      );


    const confidence =
      clamp(
        strength /
        5,
        0.04,
        0.6
      ) *
      weight;


    if (
      !Number.isFinite(
        ceilingHeight[
          target
        ]
      )
    ) {

      ceilingHeight[target] =
        height;
    }

    else {

      ceilingHeight[target] =
        lerp(
          ceilingHeight[target],
          height,
          0.04 +
          confidence *
          0.06
        );
    }


    ceilingConfidence[target] =
      clamp(
        ceilingConfidence[target] +
        confidence *
        0.02,
        0,
        1
      );
  }
}


// ==============================================================
// FLOOR INTEGRATION
// ==============================================================

function integrateFloorHeight(
  bin,
  height,
  strength
) {

  /*
    Establish a rough room-relative floor.

    Clamp strongly because monocular depth can otherwise create
    ridiculous pits.
  */

  height =
    clamp(
      height,
      -0.7,
      0.45
    );


  const confidence =
    clamp(
      strength /
      5,
      0.04,
      0.6
    );


  if (
    !Number.isFinite(
      floorHeight[
        bin
      ]
    )
  ) {

    floorHeight[bin] =
      height;
  }

  else {

    floorHeight[bin] =
      lerp(
        floorHeight[bin],
        height,
        0.05 +
        confidence *
        0.05
      );
  }


  floorConfidence[bin] =
    clamp(
      floorConfidence[bin] +
      confidence *
      0.02,
      0,
      1
    );
}


// ==============================================================
// SCAN COVERAGE
// ==============================================================

function markViewingDirection() {

  const yaw =
    currentYaw();


  const center =
    angleToBin(
      yaw
    );


  /*
    Approximately the camera's horizontal view.
  */

  const halfBins =
    Math.ceil(
      CAMERA_HFOV /
      TAU *
      MAP_BINS /
      2
    );


  for (
    let offset = -halfBins;
    offset <= halfBins;
    offset++
  ) {

    scannedAngles[
      (
        center +
        offset +
        MAP_BINS
      ) %
      MAP_BINS
    ] =
      1;
  }
}


function coveragePercent() {

  let total =
    0;


  for (
    const value of
    scannedAngles
  ) {

    total +=
      value;
  }


  return Math.round(
    total /
    MAP_BINS *
    100
  );
}


// ==============================================================
// APPEARANCE ATLAS
// ==============================================================

function accumulateAppearance(
  image
) {

  const pixels =
    image.data;


  const phoneYaw =
    currentYaw();


  const phonePitch =
    currentRelativePitch();


  /*
    Sample every 3 pixels instead of every pixel.

    This is plenty for a deliberately tiny atlas.
  */

  const step =
    3;


  for (
    let y = 0;
    y < CV_HEIGHT;
    y += step
  ) {

    const normalizedY =
      (
        y /
        (
          CV_HEIGHT -
          1
        )
      ) -
      0.5;


    const localPitch =
      -normalizedY *
      CAMERA_VFOV;


    const worldPitch =
      clamp(
        phonePitch +
        localPitch,
        -89 * DEG,
        89 * DEG
      );


    const atlasY =
      pitchToAtlasY(
        worldPitch
      );


    for (
      let x = 0;
      x < CV_WIDTH;
      x += step
    ) {

      const normalizedX =
        (
          x /
          (
            CV_WIDTH -
            1
          )
        ) -
        0.5;


      const localYaw =
        normalizedX *
        CAMERA_HFOV;


      const worldYaw =
        normalizeAngle(
          phoneYaw +
          localYaw
        );


      const atlasX =
        Math.floor(
          worldYaw /
          TAU *
          ATLAS_WIDTH
        ) %
        ATLAS_WIDTH;


      const atlasIndex =
        atlasY *
        ATLAS_WIDTH +
        atlasX;


      const pixelIndex =
        (
          y *
          CV_WIDTH +
          x
        ) *
        4;


      const r =
        pixels[
          pixelIndex
        ];

      const g =
        pixels[
          pixelIndex +
          1
        ];

      const b =
        pixels[
          pixelIndex +
          2
        ];


      /*
        Weight image center slightly more than edges.

        Camera distortion / exposure tends to be more reliable there.
      */

      const centerWeight =
        1 -
        Math.min(
          0.65,
          Math.abs(
            normalizedX
          ) *
          0.55 +
          Math.abs(
            normalizedY
          ) *
          0.30
        );


      atlasR[
        atlasIndex
      ] +=
        r *
        centerWeight;


      atlasG[
        atlasIndex
      ] +=
        g *
        centerWeight;


      atlasB[
        atlasIndex
      ] +=
        b *
        centerWeight;


      atlasWeight[
        atlasIndex
      ] +=
        centerWeight;
    }
  }
}


function pitchToAtlasY(
  pitch
) {

  /*
    Atlas vertical range:

      +90° → row 0
        0° → middle
      -90° → last row
  */

  const normalized =
    0.5 -
    pitch /
    Math.PI;


  return clamp(
    Math.floor(
      normalized *
      ATLAS_HEIGHT
    ),
    0,
    ATLAS_HEIGHT -
    1
  );
}


// ==============================================================
// FINALIZE APPEARANCE
// ==============================================================

function finalizeAppearanceAtlas() {

  /*
    Fill holes using neighboring pixels.

    Multiple passes let nearby captured colors spread a little into
    areas we did not directly observe.
  */

  for (
    let pass = 0;
    pass < 6;
    pass++
  ) {

    const newR =
      new Float32Array(
        atlasR
      );

    const newG =
      new Float32Array(
        atlasG
      );

    const newB =
      new Float32Array(
        atlasB
      );

    const newWeight =
      new Float32Array(
        atlasWeight
      );


    for (
      let y = 0;
      y < ATLAS_HEIGHT;
      y++
    ) {

      for (
        let x = 0;
        x < ATLAS_WIDTH;
        x++
      ) {

        const index =
          y *
          ATLAS_WIDTH +
          x;


        if (
          atlasWeight[
            index
          ] >
          0.2
        ) {

          continue;
        }


        let sumR =
          0;

        let sumG =
          0;

        let sumB =
          0;

        let weight =
          0;


        const neighbors = [

          [-1, 0],
          [1, 0],
          [0, -1],
          [0, 1]

        ];


        for (
          const [
            dx,
            dy
          ] of neighbors
        ) {

          const nx =
            (
              x +
              dx +
              ATLAS_WIDTH
            ) %
            ATLAS_WIDTH;


          const ny =
            y +
            dy;


          if (
            ny <
            0 ||
            ny >=
            ATLAS_HEIGHT
          ) {

            continue;
          }


          const ni =
            ny *
            ATLAS_WIDTH +
            nx;


          if (
            atlasWeight[
              ni
            ] <=
            0
          ) {

            continue;
          }


          const w =
            Math.min(
              atlasWeight[
                ni
              ],
              1
            );


          sumR +=
            getAtlasAverageChannel(
              atlasR,
              ni
            ) *
            w;


          sumG +=
            getAtlasAverageChannel(
              atlasG,
              ni
            ) *
            w;


          sumB +=
            getAtlasAverageChannel(
              atlasB,
              ni
            ) *
            w;


          weight +=
            w;
        }


        if (
          weight >
          0
        ) {

          newR[index] =
            sumR /
            weight *
            0.35;

          newG[index] =
            sumG /
            weight *
            0.35;

          newB[index] =
            sumB /
            weight *
            0.35;

          newWeight[index] =
            0.35;
        }
      }
    }


    atlasR.set(
      newR
    );

    atlasG.set(
      newG
    );

    atlasB.set(
      newB
    );

    atlasWeight.set(
      newWeight
    );
  }
}


function getAtlasAverageChannel(
  channel,
  index
) {

  const weight =
    atlasWeight[
      index
    ];


  if (
    weight <=
    0
  ) {

    return 0;
  }


  return (
    channel[
      index
    ] /
    weight
  );
}


// ==============================================================
// APPEARANCE SAMPLING
// ==============================================================

function sampleAppearance(
  yaw,
  pitch
) {

  yaw =
    normalizeAngle(
      yaw
    );


  pitch =
    clamp(
      pitch,
      -89 * DEG,
      89 * DEG
    );


  const fx =
    yaw /
    TAU *
    ATLAS_WIDTH;


  const fy =
    pitchToAtlasY(
      pitch
    );


  const x0 =
    Math.floor(
      fx
    ) %
    ATLAS_WIDTH;


  const x1 =
    (
      x0 +
      1
    ) %
    ATLAS_WIDTH;


  const tx =
    fx -
    Math.floor(
      fx
    );


  const i0 =
    fy *
    ATLAS_WIDTH +
    x0;


  const i1 =
    fy *
    ATLAS_WIDTH +
    x1;


  const color0 =
    atlasColorAt(
      i0
    );


  const color1 =
    atlasColorAt(
      i1
    );


  return {

    r:
      lerp(
        color0.r,
        color1.r,
        tx
      ),

    g:
      lerp(
        color0.g,
        color1.g,
        tx
      ),

    b:
      lerp(
        color0.b,
        color1.b,
        tx
      ),

    valid:
      color0.valid ||
      color1.valid

  };
}


function atlasColorAt(
  index
) {

  const weight =
    atlasWeight[
      index
    ];


  if (
    weight <=
    0.01
  ) {

    return {

      r:
        128,

      g:
        128,

      b:
        128,

      valid:
        false

    };
  }


  return {

    r:
      clamp(
        atlasR[
          index
        ] /
        weight,
        0,
        255
      ),

    g:
      clamp(
        atlasG[
          index
        ] /
        weight,
        0,
        255
      ),

    b:
      clamp(
        atlasB[
          index
        ] /
        weight,
        0,
        255
      ),

    valid:
      true

  };
}


// ==============================================================
// LIGHTING ANALYSIS
// ==============================================================

function analyzeLighting() {

  let totalBrightness =
    0;

  let totalWeight =
    0;

  let totalWarmth =
    0;


  let brightestYaw =
    0;

  let brightestValue =
    -Infinity;


  for (
    let x = 0;
    x < ATLAS_WIDTH;
    x++
  ) {

    let directionBrightness =
      0;

    let directionWeight =
      0;


    /*
      Favor roughly horizontal / upper parts of the panorama
      when estimating likely light direction.

      Windows and lamps tend to appear there.
    */

    for (
      let y = 8;
      y <
      Math.floor(
        ATLAS_HEIGHT *
        0.58
      );
      y++
    ) {

      const index =
        y *
        ATLAS_WIDTH +
        x;


      const weight =
        atlasWeight[
          index
        ];


      if (
        weight <=
        0.05
      ) {

        continue;
      }


      const r =
        atlasR[
          index
        ] /
        weight;

      const g =
        atlasG[
          index
        ] /
        weight;

      const b =
        atlasB[
          index
        ] /
        weight;


      const brightness =
        (
          r *
          0.299 +
          g *
          0.587 +
          b *
          0.114
        ) /
        255;


      directionBrightness +=
        brightness;

      directionWeight++;


      totalBrightness +=
        brightness;

      totalWeight++;


      /*
        Positive = warmer / more reddish.
        Negative = cooler / more bluish.
      */

      totalWarmth +=
        (
          r -
          b
        ) /
        255;
    }


    if (
      directionWeight >
      0
    ) {

      const average =
        directionBrightness /
        directionWeight;


      if (
        average >
        brightestValue
      ) {

        brightestValue =
          average;

        brightestYaw =
          x /
          ATLAS_WIDTH *
          TAU;
      }
    }
  }


  if (
    totalWeight >
    0
  ) {

    lighting.averageBrightness =
      totalBrightness /
      totalWeight;


    lighting.warmth =
      totalWarmth /
      totalWeight;
  }


  if (
    brightestValue >
    0
  ) {

    lighting.brightestValue =
      brightestValue;

    lighting.brightestYaw =
      brightestYaw;
  }
}


// ==============================================================
// ROOM FINALIZATION
// ==============================================================

function finalizeRoomGeometry() {

  finalizeWallDepth();

  finalizeCeiling();

  finalizeFloor();
}


// ==============================================================
// WALL FINALIZATION
// ==============================================================

function finalizeWallDepth() {

  let valid =
    0;


  for (
    let i = 0;
    i < MAP_BINS;
    i++
  ) {

    if (
      Number.isFinite(
        wallDepth[
          i
        ]
      )
    ) {

      valid++;
    }
  }


  if (
    valid <
    12
  ) {

    createFallbackRoom();

    return;
  }


  fillCircularMissingValues(
    wallDepth,
    DEFAULT_WALL_DISTANCE
  );


  /*
    Smooth heavily.

    Raw visual parallax is noisy.
  */

  smoothCircularArray(
    wallDepth,
    5
  );


  for (
    let i = 0;
    i < MAP_BINS;
    i++
  ) {

    wallDepth[i] =
      clamp(
        wallDepth[i],
        1.45,
        MAX_WALL_DISTANCE
      );
  }
}


// ==============================================================
// CEILING FINALIZATION
// ==============================================================

function finalizeCeiling() {

  let valid =
    0;


  for (
    let i = 0;
    i < MAP_BINS;
    i++
  ) {

    if (
      Number.isFinite(
        ceilingHeight[
          i
        ]
      )
    ) {

      valid++;
    }
  }


  if (
    valid <
    8
  ) {

    ceilingHeight.fill(
      DEFAULT_CEILING_HEIGHT
    );

    return;
  }


  fillCircularMissingValues(
    ceilingHeight,
    DEFAULT_CEILING_HEIGHT
  );


  /*
    Less smoothing than wall depth so attic / slope shapes
    can survive.
  */

  smoothCircularArray(
    ceilingHeight,
    3
  );


  for (
    let i = 0;
    i < MAP_BINS;
    i++
  ) {

    ceilingHeight[i] =
      clamp(
        ceilingHeight[i],
        MIN_CEILING_HEIGHT,
        MAX_CEILING_HEIGHT
      );
  }
}


// ==============================================================
// FLOOR FINALIZATION
// ==============================================================

function finalizeFloor() {

  let values =
    [];


  for (
    let i = 0;
    i < MAP_BINS;
    i++
  ) {

    if (
      Number.isFinite(
        floorHeight[
          i
        ]
      )
    ) {

      values.push(
        floorHeight[i]
      );
    }
  }


  /*
    Use a global-ish floor level to prevent the game from
    becoming seasick.

    Small directional variation is still allowed.
  */

  const baseFloor =
    values.length >
    0
      ?
      median(
        values
      )
      :
      0;


  for (
    let i = 0;
    i < MAP_BINS;
    i++
  ) {

    if (
      !Number.isFinite(
        floorHeight[
          i
        ]
      )
    ) {

      floorHeight[i] =
        baseFloor;
    }

    else {

      floorHeight[i] =
        lerp(
          baseFloor,
          floorHeight[i],
          0.25
        );
    }
  }


  smoothCircularArray(
    floorHeight,
    4
  );
}


// ==============================================================
// CIRCULAR ARRAY HELPERS
// ==============================================================

function fillCircularMissingValues(
  array,
  fallback
) {

  const copy =
    new Float32Array(
      array
    );


  for (
    let i = 0;
    i < array.length;
    i++
  ) {

    if (
      Number.isFinite(
        copy[
          i
        ]
      )
    ) {

      continue;
    }


    let left =
      null;

    let right =
      null;


    for (
      let distance = 1;
      distance <
      array.length /
      2;
      distance++
    ) {

      const index =
        (
          i -
          distance +
          array.length
        ) %
        array.length;


      if (
        Number.isFinite(
          copy[
            index
          ]
        )
      ) {

        left = {

          value:
            copy[
              index
            ],

          distance

        };

        break;
      }
    }


    for (
      let distance = 1;
      distance <
      array.length /
      2;
      distance++
    ) {

      const index =
        (
          i +
          distance
        ) %
        array.length;


      if (
        Number.isFinite(
          copy[
            index
          ]
        )
      ) {

        right = {

          value:
            copy[
              index
            ],

          distance

        };

        break;
      }
    }


    if (
      left &&
      right
    ) {

      const t =
        left.distance /
        (
          left.distance +
          right.distance
        );


      array[i] =
        lerp(
          left.value,
          right.value,
          t
        );
    }

    else if (
      left
    ) {

      array[i] =
        left.value;
    }

    else if (
      right
    ) {

      array[i] =
        right.value;
    }

    else {

      array[i] =
        fallback;
    }
  }
}


function smoothCircularArray(
  array,
  passes
) {

  for (
    let pass = 0;
    pass < passes;
    pass++
  ) {

    const copy =
      new Float32Array(
        array
      );


    for (
      let i = 0;
      i < array.length;
      i++
    ) {

      const a =
        copy[
          (
            i - 2 +
            array.length
          ) %
          array.length
        ];


      const b =
        copy[
          (
            i - 1 +
            array.length
          ) %
          array.length
        ];


      const c =
        copy[
          i
        ];


      const d =
        copy[
          (
            i + 1
          ) %
          array.length
        ];


      const e =
        copy[
          (
            i + 2
          ) %
          array.length
        ];


      array[i] =
        (
          a +
          b *
          2 +
          c *
          3 +
          d *
          2 +
          e
        ) /
        9;
    }
  }
}


// ==============================================================
// FALLBACK ROOM
// ==============================================================

function createFallbackRoom() {

  /*
    Rectangular-ish fallback.

    If visual depth fails, you can still enter Play Mode.
  */

  for (
    let i = 0;
    i < MAP_BINS;
    i++
  ) {

    const angle =
      binToAngle(
        i
      );


    const horizontal =
      Math.abs(
        Math.sin(
          angle
        )
      );


    const vertical =
      Math.abs(
        Math.cos(
          angle
        )
      );


    const xHit =
      3.5 /
      Math.max(
        horizontal,
        0.001
      );


    const zHit =
      4.2 /
      Math.max(
        vertical,
        0.001
      );


    wallDepth[i] =
      Math.min(
        xHit,
        zHit
      );


    ceilingHeight[i] =
      DEFAULT_CEILING_HEIGHT;


    floorHeight[i] =
      0;
  }
}


// ==============================================================
// INTERPOLATED ROOM VALUES
// ==============================================================

function sampleCircularArray(
  array,
  angle
) {

  const exact =
    normalizeAngle(
      angle
    ) /
    TAU *
    array.length;


  const a =
    Math.floor(
      exact
    ) %
    array.length;


  const b =
    (
      a +
      1
    ) %
    array.length;


  const t =
    exact -
    Math.floor(
      exact
    );


  return lerp(
    array[
      a
    ],
    array[
      b
    ],
    t
  );
}


function getBoundaryDistance(
  angle
) {

  return sampleCircularArray(
    wallDepth,
    angle
  );
}


function getCeilingHeight(
  angle
) {

  return sampleCircularArray(
    ceilingHeight,
    angle
  );
}


function getFloorHeight(
  angle
) {

  return sampleCircularArray(
    floorHeight,
    angle
  );
}


// ==============================================================
// ROOM COLLISION
// ==============================================================

function pointInsideRoom(
  x,
  z,
  margin = 0
) {

  const distance =
    Math.sqrt(
      x *
      x +
      z *
      z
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
// LIVE SCAN VISUALIZATION
// ==============================================================

function drawScanView() {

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
    Feature tracks.
  */

  ctx.strokeStyle =
    "rgba(255,255,255,0.65)";

  ctx.fillStyle =
    "rgba(255,255,255,0.8)";

  ctx.lineWidth =
    1;


  for (
    const track of
    trackedPoints
  ) {

    const x0 =
      track.x0 /
      CV_WIDTH *
      width;


    const y0 =
      track.y0 /
      CV_HEIGHT *
      height;


    const x1 =
      track.x1 /
      CV_WIDTH *
      width;


    const y1 =
      track.y1 /
      CV_HEIGHT *
      height;


    ctx.beginPath();

    ctx.moveTo(
      x0,
      y0
    );

    ctx.lineTo(
      x1,
      y1
    );

    ctx.stroke();


    ctx.beginPath();

    ctx.arc(
      x1,
      y1,
      2,
      0,
      TAU
    );

    ctx.fill();
  }


  /*
    Reticle.
  */

  ctx.strokeStyle =
    "rgba(255,255,255,0.85)";


  ctx.beginPath();

  ctx.arc(
    width /
    2,
    height /
    2,
    23,
    0,
    TAU
  );

  ctx.stroke();


  /*
    Mini radar.
  */

  drawScanMiniMap(
    width -
    82,
    120,
    62
  );
}


// ==============================================================
// SCAN MINI MAP
// ==============================================================

function drawScanMiniMap(
  centerX,
  centerY,
  radius
) {

  ctx.fillStyle =
    "rgba(0,0,0,0.45)";


  ctx.beginPath();

  ctx.arc(
    centerX,
    centerY,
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
        wallDepth[
          i
        ]
      )
    ) {

      continue;
    }


    const angle =
      binToAngle(
        i
      );


    const distance =
      wallDepth[
        i
      ];


    const r =
      distance /
      MAX_WALL_DISTANCE *
      radius *
      0.85;


    const x =
      centerX +
      Math.sin(
        angle
      ) *
      r;


    const y =
      centerY -
      Math.cos(
        angle
      ) *
      r;


    if (
      !started
    ) {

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


  /*
    Current camera direction.
  */

  const yaw =
    currentYaw();


  ctx.strokeStyle =
    "white";


  ctx.beginPath();

  ctx.moveTo(
    centerX,
    centerY
  );

  ctx.lineTo(
    centerX +
    Math.sin(
      yaw
    ) *
    radius *
    0.72,

    centerY -
    Math.cos(
      yaw
    ) *
    radius *
    0.72
  );

  ctx.stroke();
}


// ==============================================================
// MAP PREVIEW
// ==============================================================

function drawMapPreview() {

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
    Use captured average appearance instead of plain gray.
  */

  const roomColor =
    sampleAppearance(
      0,
      0
    );


  ctx.fillStyle =
    `rgb(
      ${Math.round(roomColor.r * 0.18)},
      ${Math.round(roomColor.g * 0.18)},
      ${Math.round(roomColor.b * 0.18)}
    )`;


  ctx.fillRect(
    0,
    0,
    width,
    height
  );


  const radius =
    Math.min(
      width,
      height
    ) *
    0.33;


  const centerX =
    width /
    2;


  const centerY =
    height /
    2;


  ctx.strokeStyle =
    "rgba(255,255,255,0.95)";

  ctx.lineWidth =
    2;


  ctx.beginPath();


  for (
    let i = 0;
    i <= MAP_BINS;
    i++
  ) {

    const bin =
      i %
      MAP_BINS;


    const angle =
      binToAngle(
        bin
      );


    const distance =
      wallDepth[
        bin
      ];


    const scale =
      distance /
      MAX_WALL_DISTANCE;


    const x =
      centerX +
      Math.sin(
        angle
      ) *
      radius *
      scale;


    const y =
      centerY -
      Math.cos(
        angle
      ) *
      radius *
      scale;


    if (
      i === 0
    ) {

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
    Show player origin.
  */

  ctx.fillStyle =
    "white";


  ctx.beginPath();

  ctx.arc(
    centerX,
    centerY,
    5,
    0,
    TAU
  );

  ctx.fill();


  /*
    Lighting direction.
  */

  ctx.strokeStyle =
    "rgba(255,255,200,0.9)";


  ctx.beginPath();

  ctx.moveTo(
    centerX,
    centerY
  );


  ctx.lineTo(
    centerX +
    Math.sin(
      lighting.brightestYaw
    ) *
    radius *
    0.5,

    centerY -
    Math.cos(
      lighting.brightestYaw
    ) *
    radius *
    0.5
  );


  ctx.stroke();
}


// ==============================================================
// PLAY BUTTON
// ==============================================================

function createPlayButton() {

  if (
    playButton
  ) {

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


  buttonsContainer.appendChild(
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

  scanning =
    false;

  playing =
    true;


  /*
    Camera is already dead at this point.
  */

  stopCameraCompletely();


  centerMessage
    .classList
    .add(
      "hidden"
    );


  progress.style.display =
    "none";


  startScanButton
    .classList
    .add(
      "hidden"
    );


  finishScanButton
    .classList
    .add(
      "hidden"
    );


  clearButton
    .classList
    .add(
      "hidden"
    );


  if (
    playButton
  ) {

    playButton.remove();

    playButton =
      null;
  }


  player.x =
    0;

  player.z =
    0;

  player.pitch =
    0;

  player.yaw =
    scanBaseYaw;


  createJoysticks();


  setStatus(
    "PLAY MODE — camera remains OFF"
  );
}


// ==============================================================
// PLAYER MOVEMENT
// ==============================================================

function updatePlayer(
  deltaTime
) {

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


  const moveX =
    (
      sin *
      forward +
      cos *
      strafe
    ) *
    MOVE_SPEED *
    deltaTime;


  const moveZ =
    (
      cos *
      forward -
      sin *
      strafe
    ) *
    MOVE_SPEED *
    deltaTime;


  /*
    Axis-separated collision gives a basic wall-slide effect.
  */

  const nextX =
    player.x +
    moveX;


  if (
    pointInsideRoom(
      nextX,
      player.z,
      PLAYER_RADIUS
    )
  ) {

    player.x =
      nextX;
  }


  const nextZ =
    player.z +
    moveZ;


  if (
    pointInsideRoom(
      player.x,
      nextZ,
      PLAYER_RADIUS
    )
  ) {

    player.z =
      nextZ;
  }


  player.yaw =
    normalizeAngle(
      player.yaw +
      lookStick.x *
      TURN_SPEED *
      deltaTime
    );


  player.pitch +=
    lookStick.y *
    1.35 *
    deltaTime;


  player.pitch =
    clamp(
      player.pitch,
      -70 * DEG,
      70 * DEG
    );
}


// ==============================================================
// RAY CAST
// ==============================================================

function rayDistance(
  angle
) {

  const sin =
    Math.sin(
      angle
    );


  const cos =
    Math.cos(
      angle
    );


  for (
    let distance = 0.04;
    distance < MAX_RAY_DISTANCE;
    distance += RAY_STEP
  ) {

    const x =
      player.x +
      sin *
      distance;


    const z =
      player.z +
      cos *
      distance;


    if (
      !pointInsideRoom(
        x,
        z
      )
    ) {

      return distance;
    }
  }


  return MAX_RAY_DISTANCE;
}


// ==============================================================
// LIGHTING FACTOR
// ==============================================================

function directionalLightFactor(
  surfaceYaw
) {

  /*
    Brightest captured direction becomes a weak game light source.

    This is deliberately subtle because camera auto-exposure can make
    lighting estimates unreliable.
  */

  let difference =
    Math.abs(
      normalizeAngle(
        surfaceYaw -
        lighting.brightestYaw
      )
    );


  if (
    difference >
    Math.PI
  ) {

    difference =
      TAU -
      difference;
  }


  const facing =
    (
      Math.cos(
        difference
      ) +
      1
    ) *
    0.5;


  const ambient =
    0.50 +
    lighting.averageBrightness *
    0.28;


  const directional =
    facing *
    0.24 *
    lighting.brightestValue;


  return clamp(
    ambient +
    directional,
    0.42,
    1.15
  );
}


// ==============================================================
// FIRST PERSON RENDERING
// ==============================================================

function renderGame() {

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
    Number of horizontal ray columns.

    Each column is drawn in several vertical segments so we can use
    the captured color / image atlas without rendering every physical
    screen pixel.
  */

  const columns =
    Math.min(
      240,
      Math.ceil(
        width /
        2
      )
    );


  const columnWidth =
    width /
    columns;


  const verticalSegments =
    Math.min(
      90,
      Math.ceil(
        height /
        6
      )
    );


  const segmentHeight =
    height /
    verticalSegments;


  const projectionScale =
    height /
    (
      2 *
      Math.tan(
        GAME_VFOV /
        2
      )
    );


  const horizon =
    height /
    2 +
    Math.tan(
      player.pitch
    ) *
    projectionScale;


  for (
    let column = 0;
    column < columns;
    column++
  ) {

    const normalizedColumn =
      (
        column +
        0.5
      ) /
      columns;


    const rayOffset =
      (
        normalizedColumn -
        0.5
      ) *
      GAME_HFOV;


    const rayYaw =
      normalizeAngle(
        player.yaw +
        rayOffset
      );


    let distance =
      rayDistance(
        rayYaw
      );


    /*
      Correct fisheye.
    */

    distance *=
      Math.cos(
        rayOffset
      );


    distance =
      Math.max(
        distance,
        0.08
      );


    const ceiling =
      getCeilingHeight(
        rayYaw
      );


    const floor =
      getFloorHeight(
        rayYaw
      );


    /*
      Perspective projection of ceiling-wall and floor-wall edges.
    */

    const ceilingScreenY =
      horizon -
      (
        ceiling -
        EYE_HEIGHT
      ) /
      distance *
      projectionScale;


    const floorScreenY =
      horizon -
      (
        floor -
        EYE_HEIGHT
      ) /
      distance *
      projectionScale;


    const x =
      column *
      columnWidth;


    /*
      Render each vertical segment.

      - Above wall top = ceiling
      - Between edges = wall
      - Below bottom = floor
    */

    for (
      let row = 0;
      row < verticalSegments;
      row++
    ) {

      const y =
        row *
        segmentHeight;


      const sampleY =
        y +
        segmentHeight *
        0.5;


      const viewPitch =
        player.pitch +

        Math.atan(
          (
            height /
            2 -
            sampleY
          ) /
          projectionScale
        );


      const appearance =
        sampleAppearance(
          rayYaw,
          viewPitch
        );


      let r =
        appearance.r;

      let g =
        appearance.g;

      let b =
        appearance.b;


      /*
        Fallback colors when the user didn't scan that direction.
      */

      if (
        !appearance.valid
      ) {

        if (
          sampleY <
          ceilingScreenY
        ) {

          r =
            185;

          g =
            185;

          b =
            180;
        }

        else if (
          sampleY >
          floorScreenY
        ) {

          r =
            85;

          g =
            78;

          b =
            68;
        }

        else {

          r =
            150;

          g =
            150;

          b =
            150;
        }
      }


      if (
        sampleY >=
        ceilingScreenY &&
        sampleY <=
        floorScreenY
      ) {

        /*
          WALL.

          Apply distance shading and captured lighting direction.
        */

        const distanceShade =
          clamp(
            1 -
            distance /
            15,
            0.42,
            1
          );


        const light =
          directionalLightFactor(
            rayYaw
          );


        r *=
          distanceShade *
          light;

        g *=
          distanceShade *
          light;

        b *=
          distanceShade *
          light;
      }

      else if (
        sampleY <
        ceilingScreenY
      ) {

        /*
          CEILING.

          Slightly softer and brighter.
        */

        const brightness =
          0.76 +
          lighting.averageBrightness *
          0.25;


        r *=
          brightness;

        g *=
          brightness;

        b *=
          brightness;
      }

      else {

        /*
          FLOOR.

          Darken with distance from the horizon.
        */

        const floorDarkening =
          clamp(
            0.55 +
            (
              sampleY /
              height
            ) *
            0.30,
            0.45,
            0.85
          );


        r *=
          floorDarkening;

        g *=
          floorDarkening;

        b *=
          floorDarkening;
      }


      /*
        Captured warmth / coolness is preserved naturally by RGB,
        but we add a tiny global correction derived from the scan.
      */

      const warmth =
        clamp(
          lighting.warmth,
          -0.2,
          0.2
        );


      r *=
        1 +
        warmth *
        0.08;


      b *=
        1 -
        warmth *
        0.08;


      ctx.fillStyle =
        `rgb(
          ${Math.round(clamp(r, 0, 255))},
          ${Math.round(clamp(g, 0, 255))},
          ${Math.round(clamp(b, 0, 255))}
        )`;


      ctx.fillRect(
        x,
        y,
        columnWidth +
        1,
        segmentHeight +
        1
      );
    }
  }


  drawGameMiniMap();

  drawCrosshair();
}


// ==============================================================
// GAME MINI MAP
// ==============================================================

function drawGameMiniMap() {

  const centerX =
    67;

  const centerY =
    88;

  const radius =
    53;


  ctx.fillStyle =
    "rgba(0,0,0,0.50)";


  ctx.beginPath();

  ctx.arc(
    centerX,
    centerY,
    radius,
    0,
    TAU
  );

  ctx.fill();


  ctx.strokeStyle =
    "rgba(255,255,255,0.76)";

  ctx.lineWidth =
    1;


  ctx.beginPath();


  for (
    let i = 0;
    i <= MAP_BINS;
    i++
  ) {

    const bin =
      i %
      MAP_BINS;


    const angle =
      binToAngle(
        bin
      );


    const r =
      wallDepth[
        bin
      ] /
      MAX_WALL_DISTANCE *
      radius *
      0.82;


    const x =
      centerX +
      Math.sin(
        angle
      ) *
      r;


    const y =
      centerY -
      Math.cos(
        angle
      ) *
      r;


    if (
      i === 0
    ) {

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


  const scale =
    radius *
    0.82 /
    MAX_WALL_DISTANCE;


  const playerX =
    centerX +
    player.x *
    scale;


  const playerY =
    centerY -
    player.z *
    scale;


  ctx.fillStyle =
    "white";


  ctx.beginPath();

  ctx.arc(
    playerX,
    playerY,
    4,
    0,
    TAU
  );

  ctx.fill();


  ctx.strokeStyle =
    "white";


  ctx.beginPath();

  ctx.moveTo(
    playerX,
    playerY
  );


  ctx.lineTo(
    playerX +
    Math.sin(
      player.yaw
    ) *
    16,

    playerY -
    Math.cos(
      player.yaw
    ) *
    16
  );


  ctx.stroke();


  /*
    Light direction marker.
  */

  ctx.strokeStyle =
    "rgba(255,255,190,0.8)";


  ctx.beginPath();

  ctx.moveTo(
    centerX,
    centerY
  );


  ctx.lineTo(
    centerX +
    Math.sin(
      lighting.brightestYaw
    ) *
    radius *
    0.7,

    centerY -
    Math.cos(
      lighting.brightestYaw
    ) *
    radius *
    0.7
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

function createJoysticks() {

  if (
    joystickLayer
  ) {

    return;
  }


  joystickLayer =
    document.createElement(
      "div"
    );


  Object.assign(
    joystickLayer.style,
    {

      position:
        "fixed",

      inset:
        "0",

      pointerEvents:
        "none",

      zIndex:
        "999"

    }
  );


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
    side ===
    "left"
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
        "rgba(255,255,255,.66)",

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
    element.firstElementChild;


  function update(
    clientX,
    clientY
  ) {

    const rect =
      element.getBoundingClientRect();


    const centerX =
      rect.left +
      rect.width /
      2;


    const centerY =
      rect.top +
      rect.height /
      2;


    let dx =
      clientX -
      centerX;


    let dy =
      clientY -
      centerY;


    const max =
      rect.width *
      0.33;


    const length =
      Math.sqrt(
        dx *
        dx +
        dy *
        dy
      );


    if (
      length >
      max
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
// DEBUG INFO
// ==============================================================

function updateDebug() {

  if (
    !debug
  ) {

    return;
  }


  debug.textContent =
`mode: ${
  playing
    ? "PLAY"
    : scanning
      ? "SCAN"
      : "IDLE"
}

camera:
${cameraStream ? "ACTIVE" : "OFF"}

tracked:
${trackedPoints.length}

coverage:
${coveragePercent()}%

keyframes:
${keyframes.length}

lighting:
brightness ${lighting.averageBrightness.toFixed(2)}
warmth ${lighting.warmth.toFixed(2)}
bright yaw ${(lighting.brightestYaw / DEG).toFixed(0)}°

player:
x ${player.x.toFixed(2)}
z ${player.z.toFixed(2)}
yaw ${(player.yaw / DEG).toFixed(0)}°
pitch ${(player.pitch / DEG).toFixed(0)}°`;
}


// ==============================================================
// MAIN LOOP
// ==============================================================

function startMainLoop() {

  if (
    animationFrame
  ) {

    return;
  }


  function frame(
    now
  ) {

    const deltaTime =
      Math.min(
        (
          now -
          lastFrameTime
        ) /
        1000,
        0.05
      );


    lastFrameTime =
      now;


    if (
      scanning
    ) {

      /*
        Computer vision ~6 Hz.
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


      captureKeyframe(
        now
      );


      drawScanView();


      const coverage =
        coveragePercent();


      progressFill.style.width =
        `${coverage}%`;


      setStatus(
        `Scanning locally — ${coverage}% horizontal coverage`
      );
    }


    else if (
      playing
    ) {

      updatePlayer(
        deltaTime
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
// RESET / NEW SCAN
// ==============================================================

function clearEverything() {

  scanning =
    false;

  playing =
    false;


  stopCameraCompletely();


  resetRoom();


  player.x =
    0;

  player.z =
    0;

  player.yaw =
    0;

  player.pitch =
    0;


  if (
    joystickLayer
  ) {

    joystickLayer.remove();

    joystickLayer =
      null;
  }


  moveStick.x =
    0;

  moveStick.y =
    0;

  lookStick.x =
    0;

  lookStick.y =
    0;


  if (
    playButton
  ) {

    playButton.remove();

    playButton =
      null;
  }


  ctx.clearRect(
    0,
    0,
    window.innerWidth,
    window.innerHeight
  );


  startCameraButton
    .classList
    .remove(
      "hidden"
    );


  startScanButton
    .classList
    .add(
      "hidden"
    );


  startScanButton.disabled =
    true;


  finishScanButton
    .classList
    .add(
      "hidden"
    );


  clearButton
    .classList
    .add(
      "hidden"
    );


  centerMessage
    .classList
    .remove(
      "hidden"
    );


  centerMessage.innerHTML =
    `
    <h1>Scan a Room</h1>
    <p>
      Tap Start Camera to begin a new private local scan.
    </p>
    `;


  progress.style.display =
    "none";


  progressFill.style.width =
    "0%";


  setStatus(
    "Cleared — camera OFF"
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
// PREVENT LONG-PRESS / CONTEXT MENU
// ==============================================================

document.addEventListener(
  "contextmenu",
  event => {

    event.preventDefault();
  }
);


// ==============================================================
// INITIAL UI
// ==============================================================

setStatus(
  "Ready — tap Start Camera"
);
