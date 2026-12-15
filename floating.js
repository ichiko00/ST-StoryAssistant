// Keep dragging and viewport handling independent of form rendering.
export function attachWindow(panel) {
  const handle = panel.querySelector('.sa-header');
  const mobile = matchMedia('(max-width: 600px)');
  const viewport = window.visualViewport;
  const events = new AbortController();
  const options = {signal:events.signal};
  const clamp = n => Math.min(1, Math.max(0,n));
  let drag;

  function positionKey() {
    return 'storyAssistant.panel' + (mobile.matches ? '.mobile' : '.desktop');
  }

  function bounds() {
    const w = viewport?.width ?? innerWidth, h = viewport?.height ?? innerHeight;
    const gap = mobile.matches ? 6 : 12;
    return {
      left:(viewport?.offsetLeft || 0) + gap, top:(viewport?.offsetTop || 0) + gap,
      width:Math.max(0, w - panel.offsetWidth - 2 * gap),
      height:Math.max(0, h - panel.offsetHeight - 2 * gap),
    };
  }

  function place(moving) {
    const box = bounds();
    let point = moving;
    if (!point) {
      try { point = JSON.parse(localStorage.getItem(positionKey())); } catch { /* Use default position. */ }
    }
    if (!Number.isFinite(point?.x) || !Number.isFinite(point?.y)) {
      point = mobile.matches ? {x:0.5,y:1} : {x:1,y:0.5};
    }
    panel.style.left = Math.round(box.left + clamp(point.x) * box.width) + 'px';
    panel.style.top = Math.round(box.top + clamp(point.y) * box.height) + 'px';
  }

  function layout() {
    if (!panel.open) return;
    const height = viewport?.height ?? innerHeight;
    panel.style.setProperty('--sa-view-height', height + 'px');
    place();
  }

  handle.addEventListener('pointerdown', event => {
    if (event.button !== 0 || !event.isPrimary || event.target.closest('button')) return;
    const {left,top} = panel.getBoundingClientRect();
    drag = {id:event.pointerId, x:event.clientX, y:event.clientY, left, top};
    handle.setPointerCapture(event.pointerId);
  },options);
  handle.addEventListener('pointermove', event => {
    if (event.pointerId !== drag?.id) return;
    const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
    if (!drag.point && Math.hypot(dx,dy) < 5) return;
    const box = bounds();
    drag.point = {
      x:clamp((drag.left + dx - box.left) / (box.width || 1)),
      y:clamp((drag.top + dy - box.top) / (box.height || 1)),
    };
    place(drag.point);
  },options);
  handle.addEventListener('lostpointercapture', event => {
    if (event.pointerId !== drag?.id) return;
    if (drag.point) {
      try { localStorage.setItem(positionKey(),JSON.stringify(drag.point)); } catch { /* Storage is optional. */ }
    }
    drag = null;
  },options);

  const observer = new ResizeObserver(() => {
    if (!drag && panel.open) place();
  });
  observer.observe(panel);
  window.addEventListener('resize',layout,options);
  viewport?.addEventListener('resize',layout,options);
  viewport?.addEventListener('scroll',layout,options);

  return {
    show() {
      if (!panel.open) panel.show();
      layout();
    },
    destroy() {
      observer.disconnect();
      events.abort();
    },
  };
}
