/**
 * Virtual Trackball (Shoemake 1992 Arcball + Holroyd 1998 hyperbolic sheet).
 * - Zero gimbal lock (unit quaternion representation)
 * - Smooth sphere -> hyperboloid transition (no edge-roll discontinuity)
 * - Direct screen-space dragging: grabbing any point feels like rotating a glass sphere
 */

export function quatIdentity() {
  return [0, 0, 0, 1]; // [x, y, z, w]
}

export function quatNormalize(q) {
  const len = Math.hypot(q[0], q[1], q[2], q[3]);
  if (len < 1e-8) return [0, 0, 0, 1];
  return [q[0] / len, q[1] / len, q[2] / len, q[3] / len];
}

/** Hamilton product a * b (applies rotation b first, then a). */
export function quatMul(a, b) {
  const [ax, ay, az, aw] = a;
  const [bx, by, bz, bw] = b;
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

/** Create unit quaternion from unit axis and angle in radians. */
export function quatFromAxisAngle(axis, angle) {
  const half = angle * 0.5;
  const s = Math.sin(half);
  return quatNormalize([axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(half)]);
}

/** Shortest-arc quaternion rotating unit vector u onto unit vector v. */
export function quatFromUnitVectors(u, v) {
  const dot = Math.max(-1, Math.min(1, u[0] * v[0] + u[1] * v[1] + u[2] * v[2]));
  if (dot > 0.999999) return [0, 0, 0, 1];
  if (dot < -0.999999) {
    // 180-degree flip around an arbitrary orthogonal axis
    let ax = -u[2], ay = 0, az = u[0];
    if (Math.hypot(ax, ay, az) < 1e-5) { ax = 0; ay = -u[2]; az = u[1]; }
    return quatFromAxisAngle([ax, ay, az], Math.PI);
  }
  const cx = u[1] * v[2] - u[2] * v[1];
  const cy = u[2] * v[0] - u[0] * v[2];
  const cz = u[0] * v[1] - u[1] * v[0];
  return quatNormalize([cx, cy, cz, 1 + dot]);
}

/**
 * Project pointer coordinates (clientX, clientY) inside viewport onto the
 * virtual trackball surface using Holroyd's sphere + hyperbolic sheet blend:
 *   - Inside radius r <= R/sqrt(2): sphere z = sqrt(R^2 - r^2)
 *   - Outside r > R/sqrt(2):         hyperboloid z = (R^2 / 2) / r
 */
export function projectToTrackball(clientX, clientY, rect, radiusScale = 0.85) {
  const minDim = Math.max(1, Math.min(rect.width, rect.height));
  const x = (2 * (clientX - rect.left) - rect.width) / (minDim * radiusScale);
  // Flip Y so dragging up tilts the top of the crystal away (+Y world up)
  const y = (rect.height - 2 * (clientY - rect.top)) / (minDim * radiusScale);
  const d2 = x * x + y * y;
  const z = d2 <= 0.5 ? Math.sqrt(1.0 - d2) : 0.5 / Math.sqrt(d2);
  const len = Math.hypot(x, y, z);
  return [x / len, y / len, z / len];
}

/**
 * Stateful Virtual Trackball controller for pointer events on a canvas element.
 * Note: our raytracer rotates camera/ray positions by q, so we invert the drag
 * quaternion (`conj(q_drag)`) so grabbing a crystal facet moves it with the cursor.
 */
export class VirtualTrackball {
  constructor(initialQuat = quatIdentity()) {
    this.quat = quatNormalize(initialQuat);
    this.dragging = false;
    this.hasUserRotated = false;
    this.startVec = [0, 0, 1];
    this.startQuat = this.quat;
    this.lastVec = [0, 0, 1];
    this.lastMoveTime = 0;
    // Inertial angular velocity (axis + rad/s) decayed smoothly after release
    this.angAxis = [0, 1, 0];
    this.angSpeed = 0;
    this.damping = 1.8;  // exponential decay rate (1/s)
  }

  resetUserRotated() {
    this.hasUserRotated = false;
  }

  begin(clientX, clientY, rect) {
    this.dragging = true;
    this.hasUserRotated = true;
    this.startVec = projectToTrackball(clientX, clientY, rect);
    this.startQuat = this.quat;
    this.lastVec = this.startVec;
    this.lastMoveTime = performance.now();
    this.angSpeed = 0;
  }

  move(clientX, clientY, rect) {
    if (!this.dragging) return;
    const now = performance.now();
    const dt = Math.max(0.004, Math.min(0.08, (now - this.lastMoveTime) * 0.001));

    const curVec = projectToTrackball(clientX, clientY, rect);
    // Exact path-independent Shoemake arcball from drag start (zero holonomy
    // drift).
    const dqTotal = quatFromUnitVectors(curVec, this.startVec);
    this.quat = quatNormalize(quatMul(this.startQuat, dqTotal));
    // Track incremental arc solely for release momentum.
    const dq = quatFromUnitVectors(curVec, this.lastVec);
    this.lastVec = curVec;

    // Extract instantaneous axis-angle angular velocity for smooth release momentum
    const sinHalf = Math.hypot(dq[0], dq[1], dq[2]);
    if (sinHalf > 1e-5) {
      this.lastMoveTime = now;
      const angle = 2 * Math.atan2(sinHalf, Math.max(0, Math.min(1, dq[3])));
      this.angAxis = [dq[0] / sinHalf, dq[1] / sinHalf, dq[2] / sinHalf];
      const instSpeed = Math.min(7.0, angle / dt);
      // Low-pass filter so trackpad/mouse release never spikes wildly
      this.angSpeed = this.angSpeed * 0.35 + instSpeed * 0.65;
    }
  }

  end() {
    this.dragging = false;
    // Clear stale momentum if the user paused before releasing
    if (performance.now() - this.lastMoveTime > 80) {
      this.angSpeed = 0;
    }
  }

  /** Advance inertial coasting; returns true while still coasting. */
  stepMomentum(dt) {
    if (this.dragging || this.angSpeed < 0.005) {
      if (!this.dragging) this.angSpeed = 0;
      return false;
    }
    const dq = quatFromAxisAngle(this.angAxis, this.angSpeed * dt);
    this.quat = quatNormalize(quatMul(this.quat, dq));
    this.angSpeed *= Math.exp(-this.damping * dt);
    return true;
  }

  /** Apply a gentle screen-space incremental rotation (for serene idle drift). */
  stepAuto(axis, angle) {
    if (this.dragging || angle === 0) return;
    const dq = quatFromAxisAngle(axis, angle);
    this.quat = quatNormalize(quatMul(this.quat, dq));
  }
}
