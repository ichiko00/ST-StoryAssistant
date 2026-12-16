// Keep dragging and viewport handling independent of form rendering.
export function attachWindow(panel) {
  const handle = panel.querySelector('.sa-header');
  const mobile = matchMedia('(max-width: 600px)');
  const viewport = window.visualViewport;
  const events = new AbortController();
  const options = {signal:events.signal};
  const clamp = n => Math.min(1, Math.max(0,n));
  let drag;

  // A native dialog.show() can scroll the host to its first button before we
  // get a chance to position it. A manual popover also escapes body transforms.
  const topLayer = typeof panel.showPopover === 'function';
  if (topLayer) panel.popover = 'manual';
  (topLayer ? document.body : document.documentElement).append(panel);

  function positionKey() {
    return 'storyAssistant.panel' + (mobile.matches ? '.mobile' : '.desktop');
  }

  function bounds() {
    const w = viewport?.width ?? innerWidth, h = viewport?.height ?? innerHeight;
    const gap = mobile.matches ? 6 : 12;
    const rect = panel.getBoundingClientRect();
    return {
      left:(viewport?.offsetLeft || 0) + gap, top:(viewport?.offsetTop || 0) + gap,
      width:Math.max(0, w - rect.width - 2 * gap),
      height:Math.max(0, h - rect.height - 2 * gap),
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
    const zoom = panel.currentCSSZoom || 1;
    panel.style.setProperty('--sa-left', Math.round(box.left + clamp(point.x) * box.width) / zoom + 'px');
    panel.style.setProperty('--sa-top', Math.round(box.top + clamp(point.y) * box.height) / zoom + 'px');
  }

  function layout() {
    if (panel.hidden) return;
    const zoom = panel.currentCSSZoom || 1;
    panel.style.setProperty('--sa-view-width', (viewport?.width ?? innerWidth) / zoom + 'px');
    panel.style.setProperty('--sa-view-height', (viewport?.height ?? innerHeight) / zoom + 'px');
    place(drag?.point);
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

  const observer = new ResizeObserver(layout);
  observer.observe(panel);
  window.addEventListener('resize',layout,options);
  viewport?.addEventListener('resize',layout,options);
  viewport?.addEventListener('scroll',layout,options);

  return {
    get open() { return !panel.hidden; },
    show() {
      const opening = panel.hidden;
      panel.hidden = false;
      if (topLayer && !panel.matches(':popover-open')) panel.showPopover();
      layout();
      if (opening) panel.focus({preventScroll:true});
    },
    hide() {
      drag = null;
      if (topLayer && panel.matches(':popover-open')) panel.hidePopover();
      panel.hidden = true;
    },
    destroy() {
      observer.disconnect();
      events.abort();
    },
  };
}
