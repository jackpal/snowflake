/**
 * Stage Performance Layer — Port of Apple ShowPerformance.swift.
 * - 5 analytical 2nd-order damped-spring Laban Effort profiles (clamped to dt
 * <= 0.05 s)
 * - Swing-only relational lookAt gaze (`qSwing * qZ`), barline anticipation
 * wind-up, and courtesy edge-slip in lateral traffic
 * - "The Seventh Flake" persistent slot-0 protagonist (candle-amber gel, 5
 * verbs + bow, amber welcome wash on cast: 7, O Holy Night solo bow, Silent
 * Night last-light ending)
 * - "The Lesson" call-error-repair storytelling (`sn_1`..`sn_3`,
 * `cotb_7`..`cotb_8`)
 */

import {quatFromAxisAngle, quatMul, quatNormalize} from './trackball.js?v=5';

// MARK: - Quaternion Slerp Helper

/**
 * Shortest-arc spherical linear interpolation between unit quaternions [x, y,
 * z, w].
 */
export function quatSlerp(a, b, t) {
  const ct = Math.max(0, Math.min(1, t));
  let bx = b[0];
  let by = b[1];
  let bz = b[2];
  let bw = b[3];
  let dot = a[0] * bx + a[1] * by + a[2] * bz + a[3] * bw;
  if (dot < 0) {
    dot = -dot;
    bx = -bx;
    by = -by;
    bz = -bz;
    bw = -bw;
  }
  if (dot > 0.9995) {
    return quatNormalize([
      a[0] + (bx - a[0]) * ct,
      a[1] + (by - a[1]) * ct,
      a[2] + (bz - a[2]) * ct,
      a[3] + (bw - a[3]) * ct,
    ]);
  }
  const theta0 = Math.acos(Math.max(-1, Math.min(1, dot)));
  const theta = theta0 * ct;
  const sinTheta0 = Math.sin(theta0);
  const s0 = Math.cos(theta) - (dot * Math.sin(theta)) / sinTheta0;
  const s1 = Math.sin(theta) / sinTheta0;
  return quatNormalize([
    s0 * a[0] + s1 * bx,
    s0 * a[1] + s1 * by,
    s0 * a[2] + s1 * bz,
    s0 * a[3] + s1 * bw,
  ]);
}

// MARK: - Laban Effort Profiles (Analytical 2nd-Order Damped Springs)

export const LABAN_EFFORT = {
  /** Slow, viscous, weightless drift (Silent Night, lullabies). */
  float: Object.freeze({
    omegaPos: 3.2,
    zetaPos: 0.96,
    omegaRot: 3.8,
    anticipationAmp: 0.0,
    bankStrength: 0.08,
  }),
  /** Smooth, poised ballet flow (default, cathedrals, processions). */
  glide: Object.freeze({
    omegaPos: 5.4,
    zetaPos: 0.90,
    omegaRot: 5.8,
    anticipationAmp: 0.04,
    bankStrength: 0.14,
  }),
  /** Heavy, deliberate solemnity (We Three Kings caravan, minor verses). */
  press: Object.freeze({
    omegaPos: 4.0,
    zetaPos: 1.05,
    omegaRot: 4.2,
    anticipationAmp: 0.02,
    bankStrength: 0.10,
  }),
  /**
     Crisp, witty, darting with subtle overshoot (Carol of the Bells,
     handbells, clockface).
   */
  flick: Object.freeze({
    omegaPos: 11.5,
    zetaPos: 0.72,
    omegaRot: 12.0,
    anticipationAmp: 0.09,
    bankStrength: 0.22,
  }),
  /** Bold, forceful arrival (grand climaxes, vortex, sleigh rides). */
  punch: Object.freeze({
    omegaPos: 9.0,
    zetaPos: 0.78,
    omegaRot: 9.5,
    anticipationAmp: 0.08,
    bankStrength: 0.20,
  }),
};

export function softenEffortForGentle(effort) {
  return {
    omegaPos: effort.omegaPos * 0.55,
    zetaPos: Math.max(effort.zetaPos, 0.98),
    omegaRot: effort.omegaRot * 0.55,
    anticipationAmp: 0.0,
    bankStrength: effort.bankStrength * 0.4,
  };
}

export const GAZE_RULE = Object.freeze({
  NONE: 'none',
  CAMERA: 'camera',
  HERO: 'hero',
  PARTNER: 'partner',
  BATON_HOLDER: 'batonHolder',
  ACTIVE_BELL: 'activeBell',
  TRAVEL_TANGENT: 'travelTangent',
});

export class SlotDynamics {
  constructor() {
    this.vx = 0;
    this.vy = 0;
    this.gazeTargetX = 0;
    this.gazeTargetY = 0;
    this.hasGazeTarget = false;
  }

  zeroVelocity() {
    this.vx = 0;
    this.vy = 0;
  }

  reset() {
    this.vx = 0;
    this.vy = 0;
    this.gazeTargetX = 0;
    this.gazeTargetY = 0;
    this.hasGazeTarget = false;
  }
}

// MARK: - Exact Analytical Damped Harmonic Oscillator

/**
 * Advances a 1D damped spring unconditionally stably for any clamped `dt > 0`.
 * Returns `[nextPos, nextVel]`.
 */
export function stepDampedSpring(pos, vel, target, omega, zeta, dt) {
  const cdt = Math.min(0.05, Math.max(0.0005, dt));
  const x0 = pos - target;
  const v0 = vel;
  const w = Math.max(0.5, omega);
  const z = Math.max(0.25, zeta);

  if (z < 0.999) {
    const wd = w * Math.sqrt(1.0 - z * z);
    const decay = Math.exp(-z * w * cdt);
    const c = Math.cos(wd * cdt);
    const s = Math.sin(wd * cdt);
    const a = x0;
    const b = (v0 + z * w * x0) / Math.max(wd, 1e-4);
    const nextPos = target + decay * (a * c + b * s);
    const nextVel =
        decay * ((b * wd - a * z * w) * c - (a * wd + b * z * w) * s);
    return [nextPos, nextVel];
  }
  if (z > 1.001) {
    const sr = Math.sqrt(z * z - 1.0);
    const r1 = -w * (z - sr);
    const r2 = -w * (z + sr);
    const c2 = (v0 - r1 * x0) / (r2 - r1);
    const c1 = x0 - c2;
    const e1 = Math.exp(r1 * cdt);
    const e2 = Math.exp(r2 * cdt);
    const nextPos = target + c1 * e1 + c2 * e2;
    const nextVel = c1 * r1 * e1 + c2 * r2 * e2;
    return [nextPos, nextVel];
  }
  const decay = Math.exp(-w * cdt);
  const c1 = x0;
  const c2 = v0 + w * x0;
  const nextPos = target + decay * (c1 + c2 * cdt);
  const nextVel = decay * (c2 - w * (c1 + c2 * cdt));
  return [nextPos, nextVel];
}

/**
 * Computes a pure XY swing quaternion aligning crystal-local `+Z` toward
 * `target` with a soft virtual `zDepth` and clamped angle so C-axis spin stays
 * untouched.
 */
export function swingLookAt(
    fromX, fromY, toX, toY, maxAngle = 0.68, zDepth = 1.65) {
  const dx = toX - fromX;
  const dy = toY - fromY;
  const len2 = dx * dx + dy * dy;
  if (len2 <= 1e-6) return [0, 0, 0, 1];
  const invLen = 1.0 / Math.hypot(dx, dy, zDepth);
  const dirX = dx * invLen;
  const dirY = dy * invLen;
  const dirZ = zDepth * invLen;
  const angle =
      Math.min(maxAngle, Math.acos(Math.max(-1.0, Math.min(1.0, dirZ))));
  if (angle <= 1e-4) return [0, 0, 0, 1];
  // Axis perpendicular to +Z and dir is (-dirY, dirX, 0).
  const axLen = Math.hypot(-dirY, dirX) || 1.0;
  // Negate angle to match renderer's world->local quaternion convention
  // (`rot_quat`).
  return quatFromAxisAngle([-dirY / axLen, dirX / axLen, 0], -angle);
}

// MARK: - Relational Performance Post-Pass

export function applyRelationalPerformance({
  targets,
  dynamics,
  gazeRule,
  effort,
  batonRank,
  handbellEnvs,
  barFrac,
  dt,
  isLateralTraffic,
  isTheatrical,
  skipSlotZero,
  heroLookAtZero,
}) {
  const n = targets.length;
  if (n === 0 || dynamics.length !== n) return;
  const cdt = Math.min(0.05, Math.max(0.001, dt));

  // Locate loudest active handbell (if any).
  let activeBellIdx = -1;
  let maxBell = 0.18;
  const bellLen = Math.min(n, handbellEnvs.length);
  for (let i = 0; i < bellLen; i++) {
    if (handbellEnvs[i] > maxBell) {
      maxBell = handbellEnvs[i];
      activeBellIdx = i;
    }
  }

  const heroIdx = n - 1;
  const batonIdx = Math.max(0, Math.min(n - 1, n - 1 - batonRank));

  // Beat-predictive anticipation wind-up during the final 16% of each bar.
  const antAmp = isTheatrical ? effort.anticipationAmp : 0.0;
  let antFactor = 0;
  if (antAmp > 0 && barFrac >= 0.84) {
    const u = (barFrac - 0.84) / 0.16;
    antFactor = Math.sin(u * Math.PI) * antAmp;
  }

  const gazeAlpha = 1.0 - Math.exp(-cdt * 7.5);
  const gazeWeight = isTheatrical ? 0.58 : 0.28;
  const identityQ = [0, 0, 0, 1];

  for (let i = 0; i < n; i++) {
    if (skipSlotZero && i === 0) continue;
    if (!targets[i].visible) continue;
    const posX = targets[i].x;
    const posY = targets[i].y;

    let hasLook = false;
    let lookX = 0;
    let lookY = 0;

    if (heroLookAtZero && i === heroIdx && targets[0].visible) {
      hasLook = true;
      lookX = targets[0].x;
      lookY = targets[0].y;
    } else {
      switch (gazeRule) {
        case GAZE_RULE.NONE:
          break;
        case GAZE_RULE.CAMERA:
          hasLook = true;
          lookX = posX;
          lookY = posY;
          break;
        case GAZE_RULE.HERO:
          if (i !== heroIdx && targets[heroIdx].visible) {
            hasLook = true;
            lookX = targets[heroIdx].x;
            lookY = targets[heroIdx].y;
          }
          break;
        case GAZE_RULE.PARTNER: {
          const rank = n - 1 - i;
          const partnerRank = rank % 2 === 0 ? rank + 1 : rank - 1;
          const pIdx = n - 1 - partnerRank;
          if (pIdx >= 0 && pIdx < n && pIdx !== i && targets[pIdx].visible) {
            hasLook = true;
            lookX = targets[pIdx].x;
            lookY = targets[pIdx].y;
          }
          break;
        }
        case GAZE_RULE.BATON_HOLDER:
          if (i !== batonIdx && targets[batonIdx].visible) {
            hasLook = true;
            lookX = targets[batonIdx].x;
            lookY = targets[batonIdx].y;
          }
          break;
        case GAZE_RULE.ACTIVE_BELL:
          if (activeBellIdx >= 0 && activeBellIdx !== i &&
              targets[activeBellIdx].visible) {
            hasLook = true;
            lookX = targets[activeBellIdx].x;
            lookY = targets[activeBellIdx].y;
          }
          break;
        case GAZE_RULE.TRAVEL_TANGENT: {
          const vx = dynamics[i].vx;
          const vy = dynamics[i].vy;
          const len2 = vx * vx + vy * vy;
          if (len2 > 0.002) {
            const invL = 1.0 / Math.sqrt(len2);
            hasLook = true;
            lookX = posX + vx * invL * 0.85;
            lookY = posY + vy * invL * 0.85;
          }
          break;
        }
        default:
          break;
      }
    }

    if (hasLook) {
      if (!dynamics[i].hasGazeTarget) {
        dynamics[i].gazeTargetX = lookX;
        dynamics[i].gazeTargetY = lookY;
        dynamics[i].hasGazeTarget = true;
      } else {
        dynamics[i].gazeTargetX +=
            (lookX - dynamics[i].gazeTargetX) * gazeAlpha;
        dynamics[i].gazeTargetY +=
            (lookY - dynamics[i].gazeTargetY) * gazeAlpha;
      }
      const qLook = swingLookAt(
          posX, posY, dynamics[i].gazeTargetX, dynamics[i].gazeTargetY, 0.65);
      const blended = quatSlerp(identityQ, qLook, gazeWeight);
      targets[i].quat = quatNormalize(quatMul(blended, targets[i].quat));
    }

    if (antFactor > 0) {
      const qAnt = quatFromAxisAngle([0, 0, 1], -antFactor);
      targets[i].quat = quatNormalize(quatMul(targets[i].quat, qAnt));
    }
  }

  // Courtesy edge-slip: when two active flakes pass close in lateral traffic,
  // briefly bank edge-on and yield laterally instead of ghosting through each
  // other.
  if (isLateralTraffic && isTheatrical) {
    for (let a = 0; a < n; a++) {
      if (skipSlotZero && a === 0) continue;
      if (!targets[a].visible) continue;
      for (let b = a + 1; b < n; b++) {
        if (skipSlotZero && b === 0) continue;
        if (!targets[b].visible) continue;
        const dx = targets[b].x - targets[a].x;
        const dy = targets[b].y - targets[a].y;
        const dist = Math.hypot(dx, dy);
        const minSep = (targets[a].scale + targets[b].scale) * 0.62;
        if (dist < minSep && dist > 1e-4) {
          const overlap = (minSep - dist) / minSep;
          const push = overlap * 0.055;
          const nx = dx / dist;
          const ny = dy / dist;
          targets[a].x -= nx * push;
          targets[a].y -= ny * push;
          targets[b].x += nx * push;
          targets[b].y += ny * push;
          const bank = overlap * 0.38;
          const qA = quatFromAxisAngle([0, 1, 0], bank);
          const qB = quatFromAxisAngle([0, 1, 0], -bank);
          targets[a].quat = quatNormalize(quatMul(qA, targets[a].quat));
          targets[b].quat = quatNormalize(quatMul(qB, targets[b].quat));
        }
      }
    }
  }
}

// MARK: - "The Seventh Flake" (Slot 0 Persistent Protagonist)

export class SeventhFlake {
  /**
   * Unique warm candle-amber gel reserved exclusively for the Seventh Flake.
   */
  static AMBER_GEL = Object.freeze([1.52, 1.00, 0.34, 0.88]);

  constructor() {
    this.reset();
  }

  reset() {
    this.verb = 'watch';  // 'watch' | 'rehearse' | 'venture' | 'flinch' |
                          // 'join' | 'bow'
    this.joinWash = 0;    // 0..1 brief amber welcome wash across the corps
    this.x = -0.35;
    this.y = -0.78;
    this.vx = 0;
    this.vy = 0;
    this.initialized = false;
    this.hasJoinedThisSong = false;
    this.flinchTimer = 0;
    this.delayedTilt = 0;
    this.lastPhraseGroup = -1;
    this.ventureAmount = 0;
    this.smoothedGazeX = 0;
    this.smoothedGazeY = 0;
  }

  snapToHome(safeAspect, isPortrait, isLateralTraffic) {
    const [hx, hy] =
        this._homeMark(safeAspect, isPortrait, isLateralTraffic, 0);
    this.x = hx;
    this.y = hy;
    this.vx = 0;
    this.vy = 0;
    this.initialized = true;
  }

  _homeMark(safeAspect, isPortrait, isLateralTraffic, beat) {
    if (isPortrait) {
      // Unused bottom pit band (|y| > 0.7) keeps it completely clear of all
      // ring/traffic lanes.
      const sway = Math.sin(beat * 0.22) * safeAspect * 0.14;
      return isLateralTraffic ? [sway, -0.76] :
                                [-safeAspect * 0.68 + sway * 0.5, -0.74];
    }
    return isLateralTraffic ? [-safeAspect * 0.20, -0.74] :
                              [-safeAspect * 0.86, -0.62];
  }

  /**
   * Updates the Seventh Flake for slot 0.
   * Mutates `outPose` and returns `true` if it owns slot 0's pose this frame.
   */
  update({
    targets,
    castCount,
    slotCount,
    tag,
    archetype,
    beat,
    secProgress,
    phraseGroup,
    batonRank,
    accentEnv,
    noteKick,
    bellEnv,
    isRehearseScene,
    isLateralTraffic,
    isFrozen,
    isTheatrical,
    safeAspect,
    isPortrait,
    dt,
    outPose,
  }) {
    const cdt = Math.min(0.05, Math.max(0.001, dt));
    this.joinWash = Math.max(0, this.joinWash - cdt * 0.45);

    if (!isTheatrical || slotCount < 7) return false;

    // Detect the moment the Seventh is finally admitted into a full cast: 7
    // climax.
    if (castCount >= slotCount) {
      if (!this.hasJoinedThisSong && this.initialized) {
        this.hasJoinedThisSong = true;
        this.verb = 'join';
        this.joinWash = 1.0;
      }
      // During O Holy Night's freeze cue, the Seventh alone tilts flat in a
      // quiet bow.
      if (isFrozen && tag === 'ohn_grand') {
        const qBow = quatFromAxisAngle([1, 0, 0], 0.78);
        outPose.quat = quatNormalize(quatMul(qBow, outPose.quat));
        outPose.tint = [...SeventhFlake.AMBER_GEL];
        return true;
      }
      return false;
    }

    const reverent = archetype === 'lullaby' || archetype === 'stillness' ||
        archetype === 'cathedral';
    const [homeX, homeY] =
        this._homeMark(safeAspect, isPortrait, isLateralTraffic, beat);
    if (!this.initialized) {
      this.x = homeX;
      this.y = homeY;
      this.initialized = true;
    }

    // Track the currently lit dancer (baton holder, or hero if alone).
    const heroIdx = slotCount - 1;
    const batonIdx = Math.max(1, Math.min(heroIdx, slotCount - 1 - batonRank));
    const watchIdx = targets[batonIdx].visible ? batonIdx : heroIdx;
    const watchX = targets[watchIdx].visible ? targets[watchIdx].x : 0;
    const watchY = targets[watchIdx].visible ? targets[watchIdx].y : 0.1;
    const gazeA = 1.0 - Math.exp(-cdt * 4.5);
    this.smoothedGazeX += (watchX - this.smoothedGazeX) * gazeA;
    this.smoothedGazeY += (watchY - this.smoothedGazeY) * gazeA;

    // Proximity check for flinching away from passing lateral traffic.
    let nearTraffic = false;
    if (!reverent && isLateralTraffic) {
      for (let j = 1; j < slotCount; j++) {
        if (!targets[j].visible) continue;
        if (Math.hypot(targets[j].x - this.x, targets[j].y - this.y) < 0.36) {
          nearTraffic = true;
          break;
        }
      }
    }

    if (this.flinchTimer > 0)
      this.flinchTimer = Math.max(0, this.flinchTimer - cdt);
    if (!reverent &&
        (nearTraffic ||
         (accentEnv > 0.78 && noteKick > 0.65 && this.ventureAmount > 0.18))) {
      this.verb = 'flinch';
      this.flinchTimer = 0.55;
      this.ventureAmount = Math.max(0, this.ventureAmount - 0.35);
    } else if (this.flinchTimer <= 0) {
      if (isFrozen) {
        this.verb = 'bow';
      } else if (isRehearseScene) {
        this.verb = 'rehearse';
      } else if (phraseGroup !== this.lastPhraseGroup) {
        this.lastPhraseGroup = phraseGroup;
        if (phraseGroup % 2 === 1) {
          this.verb = 'venture';
          this.ventureAmount =
              Math.min(reverent ? 0.55 : 0.42, 0.16 + secProgress * 0.32);
        } else {
          this.verb = 'watch';
        }
      }
    }

    // Compute desired target position & spring feel.
    let tx = homeX;
    let ty = homeY;
    let omega = reverent ? 3.0 : 8.5;
    let zeta = reverent ? 0.98 : 0.70;
    let fade = 0.94;
    let extraTiltX = 0;
    let extraTiltY = 0;

    if (tag === 'sn_1' || tag === 'sn_2' || tag === 'sn_3') {
      // Silent Night: keeps company from below, slowly moves closer, remains as
      // last light.
      const approach = tag === 'sn_1' ? 0.15 + secProgress * 0.25 : 0.52;
      tx = safeAspect * 0.26 * (1.0 - approach * 0.5);
      ty = -0.68 + approach * 0.46;
      fade = tag === 'sn_3' ?
          (secProgress > 0.86 ? 1.0 - (secProgress - 0.86) / 0.14 : 0.96) :
          0.92;
      if (tag === 'sn_3' && secProgress > 0.70) {
        extraTiltX = 0.72 * Math.min(1.0, (secProgress - 0.70) / 0.20);
      }
    } else if (tag === 'wtk_1' || tag === 'wtk_2') {
      // We Three Kings: small fourth traveler looking up at the star from the
      // lower left.
      tx = -safeAspect * 0.62 + Math.sin(beat * 0.18) * 0.08;
      ty = -0.68 + Math.abs(Math.sin((beat * Math.PI) / 3.0)) * 0.03;
    } else if (tag === 'cotb_7') {
      // Carol of the Bells quiet echo: stands far opposite the lone hero; hero
      // looks back.
      tx = -safeAspect * 0.48;
      ty = -0.58;
    } else {
      switch (this.verb) {
        case 'watch':
        case 'rehearse':
        case 'bow':
          tx = homeX;
          ty = homeY;
          break;
        case 'venture':
          tx = homeX + (watchX - homeX) * this.ventureAmount * 0.45;
          ty = homeY + (watchY - homeY) * this.ventureAmount * 0.45;
          break;
        case 'flinch':
          tx = homeX * 1.15;
          ty = homeY - 0.08;
          omega = 15.0;
          zeta = 0.62;
          extraTiltY = -0.45;
          break;
        case 'join':
          break;
        default:
          break;
      }
    }

    if (this.verb === 'rehearse') {
      // Delayed miniature copy of the ringing / lit tilt (1 beat behind).
      const targetReh = Math.max(bellEnv, noteKick * 0.6) *
          Math.sin((beat - 1.0) * Math.PI * 2.0) * 0.36;
      this.delayedTilt +=
          (targetReh - this.delayedTilt) * (1.0 - Math.exp(-cdt * 6.0));
      extraTiltX += this.delayedTilt;
    } else if (this.verb === 'bow') {
      extraTiltX += 0.72;
    }

    [this.x, this.vx] = stepDampedSpring(this.x, this.vx, tx, omega, zeta, cdt);
    [this.y, this.vy] = stepDampedSpring(this.y, this.vy, ty, omega, zeta, cdt);

    const qLook = swingLookAt(
        this.x, this.y, this.smoothedGazeX, this.smoothedGazeY, 0.74);
    const qSpin = quatFromAxisAngle([0, 0, 1], beat * (Math.PI / 3.0) * 0.22);
    const qAct = quatMul(
        quatFromAxisAngle([1, 0, 0], extraTiltX),
        quatFromAxisAngle([0, 1, 0], extraTiltY),
    );

    outPose.x = this.x;
    outPose.y = this.y;
    outPose.scale = isPortrait ? 0.24 : 0.28;
    outPose.depthFade = Math.max(0, Math.min(1.0, fade));
    outPose.quat = quatNormalize(quatMul(qLook, quatMul(qAct, qSpin)));
    outPose.pulseBoost = Math.max(bellEnv * 0.75, noteKick * 0.25);
    outPose.tint = [...SeventhFlake.AMBER_GEL];
    outPose.visible = outPose.depthFade > 0.01;
    return true;
  }
}

// MARK: - "The Lesson" (Demonstrate -> Miss -> Repair -> Role-Reversal)

function sampleLessonGesture(u, kind, dir) {
  const cu = Math.max(0, Math.min(1, u));
  if (kind === 'bowOnly') {
    if (cu < 0.22 || cu > 0.78) return {dx: 0, dy: 0, tiltX: 0, tiltY: 0};
    const s = Math.sin(((cu - 0.22) / 0.56) * Math.PI);
    return {dx: 0, dy: -0.095 * s, tiltX: 0.76 * s, tiltY: 0};
  }
  if (cu < 0.50) {
    // Two distinct lateral rocks (visible displacement, never a hidden 60-deg
    // spin).
    const r = Math.sin(cu * 4.0 * Math.PI);
    return {dx: dir * r * 0.085, dy: 0, tiltX: 0, tiltY: dir * r * 0.30};
  }
  if (cu < 0.68) {
    // Suspended still quarter before the ending.
    return {dx: 0, dy: 0.025, tiltX: 0, tiltY: 0};
  }
  const s = Math.sin(((cu - 0.68) / 0.32) * Math.PI);
  if (kind === 'fullGesture') {
    return {dx: 0, dy: -0.095 * s, tiltX: 0.74 * s, tiltY: 0};
  }
  // Missed ending: freezes upright with a tiny hesitant backward stiffen.
  return {dx: 0, dy: 0.01 * s, tiltX: -0.12 * s, tiltY: 0};
}

/**
 * Applies beat-indexed "The Lesson" storytelling overrides for Silent Night
 * (`sn_1`–`sn_3`) and Carol of the Bells (`cotb_6`–`cotb_8`). Returns `true` if
 * inserts should be suppressed.
 */
export function applyTheLesson({
  targets,
  tag,
  secBeat,
  meter,
  barFrac,
  secProgress,
  safeAspect,
  isPortrait,
  isTheatrical,
}) {
  if (!isTheatrical || targets.length < 7 || meter < 2.0) return false;
  const secBar = Math.max(0, Math.floor(secBeat / meter));
  const heroIdx = targets.length - 1;
  const partnerIdx = targets.length - 2;

  if (tag === 'sn_1' || tag === 'sn_2' || tag === 'sn_3') {
    const teacherX = -safeAspect * 0.40;
    const teacherY = isPortrait ? 0.16 : 0.06;
    const pupilX = safeAspect * 0.40;
    const pupilY = isPortrait ? -0.08 : 0.02;
    const duetScale = isPortrait ? 0.48 : 0.56;
    const stillQ = [0, 0, 0, 1];

    if (tag === 'sn_1') {
      // Solitary teacher introduces the full gesture on bars 2, 6, 10 toward
      // the empty side.
      if (secBar % 4 === 2) {
        const g = sampleLessonGesture(barFrac, 'fullGesture', 1.0);
        targets[heroIdx].x = teacherX + g.dx;
        targets[heroIdx].y = teacherY + g.dy;
        const q = quatMul(
            quatFromAxisAngle([1, 0, 0], g.tiltX),
            quatFromAxisAngle([0, 1, 0], g.tiltY),
        );
        targets[heroIdx].quat = quatNormalize(quatMul(q, stillQ));
      }
      return true;
    }

    if (tag === 'sn_2' && secProgress < 0.88) {
      // Equal medium framing on opposite sides so the exchange is unmistakable.
      targets[heroIdx].x = teacherX;
      targets[heroIdx].y = teacherY;
      targets[heroIdx].scale = duetScale;
      targets[heroIdx].depthFade = 1.0;
      targets[heroIdx].visible = true;

      targets[partnerIdx].x = pupilX;
      targets[partnerIdx].y = pupilY;
      targets[partnerIdx].scale = duetScale;
      targets[partnerIdx].depthFade = 0.96;
      targets[partnerIdx].visible = true;

      const phase = secBar % 4;
      const tLook = swingLookAt(teacherX, teacherY, pupilX, pupilY, 0.36);
      const pLook = swingLookAt(pupilX, pupilY, teacherX, teacherY, 0.36);

      if (phase === 0) {
        // Teacher demonstrates; pupil watches still.
        const g = sampleLessonGesture(barFrac, 'fullGesture', 1.0);
        targets[heroIdx].x += g.dx;
        targets[heroIdx].y += g.dy;
        targets[heroIdx].quat = quatNormalize(
            quatMul(
                quatFromAxisAngle([1, 0, 0], g.tiltX),
                quatMul(quatFromAxisAngle([0, 1, 0], g.tiltY), tLook),
                ),
        );
        targets[partnerIdx].quat = pLook;
      } else if (phase === 1) {
        // Pupil tries and omits the bow; teacher stays perfectly still.
        const g = sampleLessonGesture(barFrac, 'missedEnding', -1.0);
        targets[heroIdx].quat = tLook;
        targets[partnerIdx].x += g.dx;
        targets[partnerIdx].y += g.dy;
        targets[partnerIdx].quat = quatNormalize(
            quatMul(
                quatFromAxisAngle([1, 0, 0], g.tiltX),
                quatMul(quatFromAxisAngle([0, 1, 0], g.tiltY), pLook),
                ),
        );
      } else if (phase === 2) {
        // Teacher backs up slightly and repeats only the missing bow.
        const g = sampleLessonGesture(barFrac, 'bowOnly', 1.0);
        targets[heroIdx].x -= 0.04;
        targets[heroIdx].y += g.dy;
        targets[heroIdx].quat = quatNormalize(
            quatMul(quatFromAxisAngle([1, 0, 0], g.tiltX), tLook),
        );
        targets[partnerIdx].quat = pLook;
      } else {
        // Shared quiet rest.
        targets[heroIdx].quat = tLook;
        targets[partnerIdx].quat = pLook;
      }
      return true;
    }

    if (tag === 'sn_3' && secBar < 4) {
      // Role reversal: pupil leads the full gesture first, teacher answers with
      // the bow.
      targets[heroIdx].x = teacherX;
      targets[heroIdx].y = teacherY;
      targets[heroIdx].scale = duetScale;
      targets[partnerIdx].x = pupilX;
      targets[partnerIdx].y = pupilY;
      targets[partnerIdx].scale = duetScale;
      const tLook = swingLookAt(teacherX, teacherY, pupilX, pupilY, 0.36);
      const pLook = swingLookAt(pupilX, pupilY, teacherX, teacherY, 0.36);
      if (secBar % 2 === 0) {
        const g = sampleLessonGesture(barFrac, 'fullGesture', -1.0);
        targets[partnerIdx].x += g.dx;
        targets[partnerIdx].y += g.dy;
        targets[partnerIdx].quat = quatNormalize(
            quatMul(
                quatFromAxisAngle([1, 0, 0], g.tiltX),
                quatMul(quatFromAxisAngle([0, 1, 0], g.tiltY), pLook),
                ),
        );
        targets[heroIdx].quat = tLook;
      } else {
        const g = sampleLessonGesture(barFrac, 'bowOnly', 1.0);
        targets[heroIdx].y += g.dy;
        targets[heroIdx].quat = quatNormalize(
            quatMul(quatFromAxisAngle([1, 0, 0], g.tiltX), tLook),
        );
        targets[partnerIdx].quat = pLook;
      }
      return true;
    }
  }

  // Carol of the Bells: the amber Seventh Flake misses the bank in cotb_6,
  // privately rehearses it on the empty stage in cotb_7, and initiates it in
  // cotb_8.
  if (tag === 'cotb_7' && secBar >= 2 && secBar <= 5 && targets[0].visible) {
    const g = sampleLessonGesture(barFrac, 'bowOnly', 1.0);
    targets[0].x = -safeAspect * 0.24;
    targets[0].y = -0.34 + g.dy;
    targets[0].quat = quatNormalize(
        quatMul(quatFromAxisAngle([1, 0, 0], g.tiltX), targets[0].quat),
    );
    return true;
  }
  if (tag === 'cotb_8' && secBar === 0 && targets[0].visible) {
    const g = sampleLessonGesture(barFrac, 'bowOnly', 1.0);
    targets[0].y += g.dy;
    targets[0].quat = quatNormalize(
        quatMul(quatFromAxisAngle([1, 0, 0], g.tiltX), targets[0].quat),
    );
    return true;
  }
  if (tag === 'cotb_8' && secBar === 1) {
    // The 6 others answer the Seventh Flake's bow in staggered reverse order.
    for (let j = 1; j < targets.length; j++) {
      if (!targets[j].visible) continue;
      const delay = (targets.length - 1 - j) * 0.08;
      const g =
          sampleLessonGesture(Math.max(0, barFrac - delay), 'bowOnly', -1.0);
      targets[j].y += g.dy;
      targets[j].quat = quatNormalize(
          quatMul(quatFromAxisAngle([1, 0, 0], g.tiltX), targets[j].quat),
      );
    }
    return true;
  }

  return false;
}
