// Transparent 2D overlay canvas synchronized to NiiVue's backing store for drawing:
// - Freehand screen-space lasso polygons (with clear 2D-projection visual feedback)
// - Spherical brush cursor ring / hit-point feedback

export class InteractionOverlay {
  constructor(overlayCanvas, baseCanvas) {
    this.canvas = overlayCanvas;
    this.baseCanvas = baseCanvas;
    this.ctx = overlayCanvas.getContext("2d");
    this.lassoPoints = [];
    this.brushMarker = null; // { x, y, radiusPx, label }
    this.syncSize();
  }

  syncSize() {
    const w = this.baseCanvas.width || Math.round(this.baseCanvas.clientWidth * (window.devicePixelRatio || 1));
    const h = this.baseCanvas.height || Math.round(this.baseCanvas.clientHeight * (window.devicePixelRatio || 1));
    if (w > 0 && h > 0 && (this.canvas.width !== w || this.canvas.height !== h)) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
  }

  setInteractive(active) {
    this.canvas.dataset.interactive = active ? "true" : "false";
  }

  setLassoPoints(points) {
    this.lassoPoints = points;
    this.draw();
  }

  setBrushMarker(marker) {
    this.brushMarker = marker;
    this.draw();
  }

  clear() {
    this.lassoPoints = [];
    this.brushMarker = null;
    this.draw();
  }

  draw() {
    this.syncSize();
    const { ctx, canvas } = this;
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    const dpr = window.devicePixelRatio || 1;

    if (this.lassoPoints.length >= 2) {
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(this.lassoPoints[0][0], this.lassoPoints[0][1]);
      for (let i = 1; i < this.lassoPoints.length; i += 1) {
        ctx.lineTo(this.lassoPoints[i][0], this.lassoPoints[i][1]);
      }
      ctx.closePath();
      ctx.fillStyle = "rgba(107, 164, 66, 0.16)";
      ctx.fill();
      ctx.strokeStyle = "rgba(255, 224, 51, 0.95)";
      ctx.lineWidth = 2 * dpr;
      ctx.setLineDash([6 * dpr, 4 * dpr]);
      ctx.stroke();
      ctx.restore();
    }

    if (this.brushMarker) {
      const { x, y, radiusPx, label } = this.brushMarker;
      ctx.save();
      ctx.beginPath();
      ctx.arc(x, y, Math.max(4 * dpr, radiusPx), 0, Math.PI * 2);
      ctx.strokeStyle = "rgba(107, 164, 66, 0.95)";
      ctx.lineWidth = 2 * dpr;
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(x, y, 2.5 * dpr, 0, Math.PI * 2);
      ctx.fillStyle = "rgba(255, 224, 51, 0.95)";
      ctx.fill();
      if (label) {
        ctx.font = `${11 * dpr}px "SF Mono", Consolas, monospace`;
        ctx.fillStyle = "rgba(255, 255, 255, 0.92)";
        ctx.fillText(label, x + Math.max(8 * dpr, radiusPx + 4 * dpr), y - 4 * dpr);
      }
      ctx.restore();
    }
  }
}
