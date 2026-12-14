/* DeepSeekDeck cyber background — Neural Grid.
   Injected as a string into every loaded page (loading screen + dsh Web UI).
   Pure canvas, zero dependencies. Guards against double-injection.

   Interaction:
   - mouse proximity attracts nodes, highlights links, emits ripples
   - bottom slider morphs "energy": node count, speed, link distance, glow,
     and color palette (cyan -> magenta) all interpolate 0..1
*/
(function () {
  if (window.__hdCyberBg) return
  window.__hdCyberBg = true

  var PALETTE_LOW = { r: 43, g: 210, b: 255 }   // cyan (calm)
  var PALETTE_HIGH = { r: 255, g: 79, b: 216 }  // magenta (storm)

  function lerp(a, b, t) { return a + (b - a) * t }
  function mix(c1, c2, t) {
    return {
      r: Math.round(lerp(c1.r, c2.r, t)),
      g: Math.round(lerp(c1.g, c2.g, t)),
      b: Math.round(lerp(c1.b, c2.b, t))
    }
  }
  function rgba(c, a) { return 'rgba(' + c.r + ',' + c.g + ',' + c.b + ',' + a + ')' }

  var canvas = document.createElement('canvas')
  canvas.id = 'hd-cyber-canvas'
  var ctx = canvas.getContext('2d')
  var dpr = Math.min(window.devicePixelRatio || 1, 2)
  var W = 0, H = 0
  var nodes = []
  var ripples = []
  var mouse = { x: -9999, y: -9999, active: false }

  // energy 0..1 — persisted so it survives dsh UI reloads
  var energy = 0.6
  try {
    var saved = localStorage.getItem('hd-cyber-energy')
    if (saved !== null) energy = Math.max(0, Math.min(1, parseFloat(saved)))
  } catch (e) {}

  function params() {
    return {
      count: Math.round(lerp(40, 150, energy)),
      speed: lerp(0.15, 0.9, energy),
      linkDist: lerp(110, 175, energy),
      glow: lerp(0.5, 1.6, energy),
      lineAlpha: lerp(0.18, 0.5, energy)
    }
  }

  function makeNode() {
    var p = params()
    return {
      x: Math.random() * W,
      y: Math.random() * H,
      vx: (Math.random() - 0.5) * p.speed,
      vy: (Math.random() - 0.5) * p.speed,
      r: Math.random() * 1.6 + 0.8
    }
  }

  function rebuildNodes() {
    var target = params().count
    while (nodes.length < target) nodes.push(makeNode())
    if (nodes.length > target) nodes.length = target
  }

  function resize() {
    W = window.innerWidth
    H = window.innerHeight
    canvas.width = W * dpr
    canvas.height = H * dpr
    canvas.style.width = W + 'px'
    canvas.style.height = H + 'px'
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  }

  function step() {
    var p = params()
    ctx.clearRect(0, 0, W, H)

    // update + integrate
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i]
      // mouse attraction
      if (mouse.active) {
        var dx = mouse.x - n.x, dy = mouse.y - n.y
        var d2 = dx * dx + dy * dy
        if (d2 < 26000 && d2 > 1) {
          var f = 26 / d2
          n.vx += dx * f * 0.0016
          n.vy += dy * f * 0.0016
        }
      }
      n.x += n.vx
      n.y += n.vy
      // damping toward target speed keeps it lively but bounded
      var sp = Math.sqrt(n.vx * n.vx + n.vy * n.vy)
      var maxs = p.speed * 3
      if (sp > maxs) { n.vx *= maxs / sp; n.vy *= maxs / sp }
      if (n.x < 0 || n.x > W) n.vx *= -1
      if (n.y < 0 || n.y > H) n.vy *= -1
      n.x = Math.max(0, Math.min(W, n.x))
      n.y = Math.max(0, Math.min(H, n.y))
    }

    var colLow = mix(PALETTE_LOW, PALETTE_HIGH, energy * 0.6)
    var colHigh = mix(PALETTE_LOW, PALETTE_HIGH, Math.min(1, energy * 0.6 + 0.4))

    // links
    var ld = p.linkDist
    for (var a = 0; a < nodes.length; a++) {
      for (var b = a + 1; b < nodes.length; b++) {
        var na = nodes[a], nb = nodes[b]
        var lx = na.x - nb.x, ly = na.y - nb.y
        var dist = Math.sqrt(lx * lx + ly * ly)
        if (dist < ld) {
          var t = 1 - dist / ld
          ctx.strokeStyle = rgba(colLow, t * p.lineAlpha)
          ctx.lineWidth = t * 1.2
          ctx.beginPath()
          ctx.moveTo(na.x, na.y)
          ctx.lineTo(nb.x, nb.y)
          ctx.stroke()
        }
      }
    }

    // mouse -> node links (highlight)
    if (mouse.active) {
      for (var m = 0; m < nodes.length; m++) {
        var nm = nodes[m]
        var mx = mouse.x - nm.x, my = mouse.y - nm.y
        var md = Math.sqrt(mx * mx + my * my)
        if (md < ld * 1.4) {
          var mt = 1 - md / (ld * 1.4)
          ctx.strokeStyle = rgba(colHigh, mt * 0.7)
          ctx.lineWidth = mt * 1.6
          ctx.beginPath()
          ctx.moveTo(mouse.x, mouse.y)
          ctx.lineTo(nm.x, nm.y)
          ctx.stroke()
        }
      }
    }

    // nodes with glow
    for (var k = 0; k < nodes.length; k++) {
      var nd = nodes[k]
      ctx.beginPath()
      ctx.arc(nd.x, nd.y, nd.r, 0, Math.PI * 2)
      ctx.fillStyle = rgba(colHigh, 0.95)
      ctx.shadowBlur = 8 * p.glow
      ctx.shadowColor = rgba(colHigh, 0.9)
      ctx.fill()
    }
    ctx.shadowBlur = 0

    // ripples (mouse clicks / proximity pulses)
    for (var r = ripples.length - 1; r >= 0; r--) {
      var rp = ripples[r]
      rp.radius += 2.4
      rp.alpha *= 0.94
      if (rp.alpha < 0.03) { ripples.splice(r, 1); continue }
      ctx.strokeStyle = rgba(colHigh, rp.alpha)
      ctx.lineWidth = 1.4
      ctx.beginPath()
      ctx.arc(rp.x, rp.y, rp.radius, 0, Math.PI * 2)
      ctx.stroke()
    }

    // Continue the loop. Prefer rAF, but fall back to a timer if rAF doesn't
    // fire (some embedded/isolated contexts throttle it), so the animation
    // never silently stalls.
    var advanced = false
    function next() { if (advanced) return; advanced = true; step() }
    requestAnimationFrame(next)
    setTimeout(next, 32)
  }

  // --- interaction ---
  window.addEventListener('resize', function () { resize(); rebuildNodes() })
  document.addEventListener('mousemove', function (e) {
    mouse.x = e.clientX; mouse.y = e.clientY; mouse.active = true
  }, { passive: true })
  document.addEventListener('mouseleave', function () { mouse.active = false })
  document.addEventListener('mousedown', function (e) {
    ripples.push({ x: e.clientX, y: e.clientY, radius: 4, alpha: 0.8 })
  }, { passive: true })

  function buildDock() {
    if (document.getElementById('hd-cyber-dock')) return
    var dock = document.createElement('div')
    dock.id = 'hd-cyber-dock'
    var label = document.createElement('span')
    label.className = 'hd-label'
    label.textContent = 'CYBER'
    var slider = document.createElement('input')
    slider.id = 'hd-cyber-slider'
    slider.type = 'range'
    slider.min = '0'; slider.max = '100'; slider.step = '1'
    slider.value = String(Math.round(energy * 100))
    slider.addEventListener('input', function () {
      energy = parseInt(slider.value, 10) / 100
      try { localStorage.setItem('hd-cyber-energy', String(energy)) } catch (e) {}
      rebuildNodes()
    })
    dock.appendChild(label)
    dock.appendChild(slider)
    document.body.appendChild(dock)
  }

  function boot() {
    if (!document.body) { setTimeout(boot, 50); return }
    document.body.appendChild(canvas)
    resize()
    rebuildNodes()
    buildDock()
    // Kick the loop. Some embedding contexts throttle rAF before first paint,
    // so drive the first frames with a timer, then hand off to rAF.
    var started = false
    function kick() {
      if (started) return
      started = true
      step()
    }
    setTimeout(kick, 0)
    requestAnimationFrame(kick)
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true })
  } else {
    boot()
  }
})();
