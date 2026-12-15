//! In-memory WGSL Z-Buffer Stereo 3D Reprojection patch for `wgpu_worker.js` + `game.js` guard.

const STEREO_STATE_SNIPPET: &str = "\
let fpvStereoEnabled = true, fpvStereoIpd = 1.0, fpvStereoConv = 0.02;\n\
let fpvMainDepthId = 0, fpvMainDepthClear = 0.0;\n\
let stereoBlit = null, stereoUbo = null, stereoSampler = null;\n\
if (typeof BroadcastChannel !== 'undefined') {\n\
\ttry {\n\
\t\tnew BroadcastChannel('fpv-stereo').onmessage = (ev) => {\n\
\t\t\tconst d = ev.data || {};\n\
\t\t\tif (typeof d.stereo === 'boolean') fpvStereoEnabled = d.stereo;\n\
\t\t\tif (typeof d.ipd === 'number' && Number.isFinite(d.ipd)) fpvStereoIpd = Math.max(0.0, Math.min(3.0, d.ipd));\n\
\t\t\tif (typeof d.conv === 'number' && Number.isFinite(d.conv)) fpvStereoConv = Math.max(-0.2, Math.min(0.2, d.conv));\n\
\t\t};\n\
\t} catch (_) {}\n\
}";

const STEREO_BLIT_FN: &str = "\
function makeStereoBlit() {\n\
\tconst module = device.createShaderModule({ code: `\n\
\t\tstruct StereoParams {\n\
\t\t\tp0: vec4f, // x=ipdStrength, y=convergence, z=reverseZ (1.0 or 0.0), w=maxShiftPx\n\
\t\t\tp1: vec4f, // x=srcW, y=srcH, z=outW, w=outH\n\
\t\t};\n\
\t\t@group(0) @binding(0) var src: texture_2d<f32>;\n\
\t\t@group(0) @binding(1) var depthTex: texture_depth_2d;\n\
\t\t@group(0) @binding(2) var<uniform> u: StereoParams;\n\
\t\t@group(0) @binding(3) var srcSampler: sampler;\n\
\t\t@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {\n\
\t\t\tvar p = array<vec2f, 3>(vec2f(-1, -1), vec2f(3, -1), vec2f(-1, 3));\n\
\t\t\treturn vec4f(p[i], 0, 1);\n\
\t\t}\n\
\t\tfn depthToDisp(rawZ: f32) -> f32 {\n\
\t\t\tlet linClose = select(clamp(1.0 - rawZ, 0.0, 0.35), clamp(rawZ, 0.0, 0.25), u.p0.z > 0.5);\n\
\t\t\tlet maxShift = u.p0.w * u.p0.x;\n\
\t\t\tlet shift = (linClose * 4.5 - u.p0.y) * maxShift;\n\
\t\t\treturn clamp(shift, -maxShift, maxShift);\n\
\t\t}\n\
\t\t@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {\n\
\t\t\tlet outW = u.p1.z;\n\
\t\t\tlet halfW = outW * 0.5;\n\
\t\t\tlet isRight = pos.x >= halfW;\n\
\t\t\tlet eyeSign = select(-1.0, 1.0, isRight);\n\
\t\t\tlet localX = select(pos.x, pos.x - halfW, isRight);\n\
\t\t\tlet srcX = (localX / max(1.0, halfW)) * u.p1.x;\n\
\t\t\tlet srcY = clamp((pos.y / max(1.0, u.p1.w)) * u.p1.y, 0.0, u.p1.y - 1.0);\n\
\t\t\tlet iy = i32(srcY);\n\
\t\t\tlet maxIx = i32(u.p1.x) - 1;\n\
\n\
\t\t\tvar bestDisp = 0.0;\n\
\t\t\tvar bestClose = -1.0;\n\
\t\t\tfor (var step = 0; step < 8; step++) {\n\
\t\t\t\tlet frac = f32(step) / 7.0;\n\
\t\t\t\tlet probeShift = (frac * 2.0 - 0.5) * (u.p0.w * u.p0.x);\n\
\t\t\t\tlet px = clamp(i32(round(srcX - eyeSign * probeShift)), 0, maxIx);\n\
\t\t\t\tlet d = textureLoad(depthTex, vec2i(px, iy), 0);\n\
\t\t\t\tlet disp = depthToDisp(d);\n\
\t\t\t\tlet wantX = f32(px) + eyeSign * disp;\n\
\t\t\t\tlet err = abs(wantX - srcX);\n\
\t\t\t\tlet closeScore = select(1.0 - d, d, u.p0.z > 0.5);\n\
\t\t\t\tif (err < 3.4 && closeScore > bestClose) {\n\
\t\t\t\t\tbestClose = closeScore;\n\
\t\t\t\t\tbestDisp = disp;\n\
\t\t\t\t}\n\
\t\t\t}\n\
\t\t\tlet centerD = textureLoad(depthTex, vec2i(clamp(i32(round(srcX)), 0, maxIx), iy), 0);\n\
\t\t\tif (bestClose < 0.0) {\n\
\t\t\t\tbestDisp = depthToDisp(centerD);\n\
\t\t\t}\n\
\t\t\tlet sampleX = clamp(srcX - eyeSign * bestDisp, 0.5, u.p1.x - 0.5);\n\
\t\t\tlet uv = vec2f(sampleX / u.p1.x, (srcY + 0.5) / u.p1.y);\n\
\t\t\tlet texel = vec2f(1.0 / u.p1.x, 1.0 / u.p1.y);\n\
\n\
\t\t\tlet c = textureSampleLevel(src, srcSampler, uv, 0.0).rgb;\n\
\t\t\tlet n = textureSampleLevel(src, srcSampler, uv + vec2f(0.0, -texel.y), 0.0).rgb;\n\
\t\t\tlet s = textureSampleLevel(src, srcSampler, uv + vec2f(0.0,  texel.y), 0.0).rgb;\n\
\t\t\tlet e = textureSampleLevel(src, srcSampler, uv + vec2f( texel.x, 0.0), 0.0).rgb;\n\
\t\t\tlet w = textureSampleLevel(src, srcSampler, uv + vec2f(-texel.x, 0.0), 0.0).rgb;\n\
\t\t\tlet mn = min(c, min(min(n, s), min(e, w)));\n\
\t\t\tlet mx = max(c, max(max(n, s), max(e, w)));\n\
\t\t\tlet amp = sqrt(clamp(min(mn, vec3f(1.0) - mx) / max(mx, vec3f(0.0001)), vec3f(0.0), vec3f(1.0)));\n\
\t\t\tlet sharpStrength = select(-0.10, -0.18, u.p1.w > u.p1.y + 1.0);\n\
\t\t\tlet wCas = amp * sharpStrength;\n\
\t\t\tlet sharp = (c + (n + s + e + w) * wCas) / (vec3f(1.0) + 4.0 * wCas);\n\
\t\t\treturn vec4f(clamp(sharp, vec3f(0.0), vec3f(1.0)), 1.0);\n\
\t\t}` });\n\
\tstereoBlit = device.createRenderPipeline({\n\
\t\tlayout: 'auto',\n\
\t\tvertex: { module, entryPoint: 'vs' },\n\
\t\tfragment: { module, entryPoint: 'fs', targets: [{ format: canvasFormat }] },\n\
\t});\n\
\tstereoUbo = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });\n\
\tstereoSampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' });\n\
}";

const PRESENT_HOOK: &str = "\t\tconst dt = fpvStereoEnabled && fpvMainDepthId ? objs.get(fpvMainDepthId) : null;\n\
\t\tconst canStereo = !!(dt && dt.kind === 'texture' && dt.tex && dt.format && dt.format.startsWith('depth')\n\
\t\t\t&& dt.desc.sampleCount === 1 && (dt.desc.usage & GPUTextureUsage.TEXTURE_BINDING)\n\
\t\t\t&& dt.desc.size.width === t.desc.size.width && dt.desc.size.height === t.desc.size.height);\n\
\t\tif (canStereo) {\n\
\t\t\tif (!stereoBlit) makeStereoBlit();\n\
\t\t\tconst sw = t.desc.size.width, sh = t.desc.size.height;\n\
\t\t\tconst revZ = fpvMainDepthClear <= 0.5 ? 1.0 : 0.0;\n\
\t\t\tconst uData = new Float32Array([fpvStereoIpd, fpvStereoConv, revZ, sw * 0.016, sw, sh, canvas.width, canvas.height]);\n\
\t\t\tdevice.queue.writeBuffer(stereoUbo, 0, uData);\n\
\t\t\tif (!t.stereoBG || t.stereoBGTex !== dt.tex) {\n\
\t\t\t\tt.stereoBGTex = dt.tex;\n\
\t\t\t\tt.stereoBG = device.createBindGroup({\n\
\t\t\t\t\tlayout: stereoBlit.getBindGroupLayout(0),\n\
\t\t\t\t\tentries: [\n\
\t\t\t\t\t\t{ binding: 0, resource: t.tex.createView({ dimension: '2d', baseMipLevel: 0, mipLevelCount: 1 }) },\n\
\t\t\t\t\t\t{ binding: 1, resource: dt.tex.createView({ dimension: '2d', baseMipLevel: 0, mipLevelCount: 1, aspect: 'depth-only' }) },\n\
\t\t\t\t\t\t{ binding: 2, resource: { buffer: stereoUbo } },\n\
\t\t\t\t\t\t{ binding: 3, resource: stereoSampler },\n\
\t\t\t\t\t],\n\
\t\t\t\t});\n\
\t\t\t}\n\
\t\t\tconst pass2 = getEncoder().beginRenderPass({ colorAttachments: [{ view: canvasCtx.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store' }] });\n\
\t\t\tpass2.setPipeline(stereoBlit);\n\
\t\t\tpass2.setBindGroup(0, t.stereoBG);\n\
\t\t\tpass2.draw(3);\n\
\t\t\tpass2.end();\n\
\t\t} else {\n\
\t\t\tif (!blit) makeBlit();\n\
\t\t\tconst pass2 = getEncoder().beginRenderPass({ colorAttachments: [{ view: canvasCtx.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store' }] });\n\
\t\t\tpass2.setPipeline(blit);\n\
\t\t\tif (!t.blitBG) t.blitBG = device.createBindGroup({ layout: blit.getBindGroupLayout(0), entries: [{ binding: 0, resource: t.tex.createView({ dimension: '2d', baseMipLevel: 0, mipLevelCount: 1 }) }] });\n\
\t\t\tpass2.setBindGroup(0, t.blitBG);\n\
\t\t\tpass2.draw(3);\n\
\t\t\tpass2.end();\n\
\t\t}";

pub fn patch_wgpu_worker(src: &str) -> Result<String, &'static str> {
    let mut text = src.replace("\r\n", "\n");

    let a1 = "let canvas = null, canvasCtx = null, canvasFormat = null, blit = null, canvasConfigured = false;";
    text = replace_once(&text, a1, &format!("{a1}\n{STEREO_STATE_SNIPPET}"))
        .ok_or("Anchor 1 (state vars) not found in wgpu_worker.js")?;

    let a2 = "function clearDS(id, mip, slice, flags, depth, stencil) {\n\tconst t = objs.get(id);\n\tif (!t || t.kind !== 'texture') return;";
    text = replace_once(&text, a2, &format!("{a2}\n\tif (flags & 1) t.lastClearDepth = depth;"))
        .ok_or("Anchor 2 (clearDS) not found in wgpu_worker.js")?;

    let a3 = "function makeBlit() {";
    text = replace_once(&text, a3, &format!("{STEREO_BLIT_FN}\n{a3}"))
        .ok_or("Anchor 3 (makeBlit) not found in wgpu_worker.js")?;

    let a6 = "\t\tif (!canvasConfigured || canvas.width !== t.desc.size.width || canvas.height !== t.desc.size.height) {\n\
\t\t\tcanvas.width = t.desc.size.width; canvas.height = t.desc.size.height;\n\
\t\t\tcanvasCtx.configure({ device, format: canvasFormat, alphaMode: 'opaque' });\n\
\t\t\tcanvasConfigured = true;\n\
\t\t}";
    let r6 = "\t\tconst wantW = fpvStereoEnabled ? Math.min(2560, Math.max(t.desc.size.width * 2, 1920)) : t.desc.size.width;\n\
\t\tconst wantH = fpvStereoEnabled ? Math.max(t.desc.size.height, 1080) : t.desc.size.height;\n\
\t\tif (!canvasConfigured || canvas.width !== wantW || canvas.height !== wantH) {\n\
\t\t\tcanvas.width = wantW; canvas.height = wantH;\n\
\t\t\tcanvasCtx.configure({ device, format: canvasFormat, alphaMode: 'opaque' });\n\
\t\t\tcanvasConfigured = true;\n\
\t\t}";
    text = replace_once(&text, a6, r6)
        .ok_or("Anchor 6 (canvas resize) not found in wgpu_worker.js")?;

    let a4 = "\t\tif (!blit) makeBlit();\n\
\t\tconst pass2 = getEncoder().beginRenderPass({ colorAttachments: [{ view: canvasCtx.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store' }] });\n\
\t\tpass2.setPipeline(blit);\n\
\t\tif (!t.blitBG) t.blitBG = device.createBindGroup({ layout: blit.getBindGroupLayout(0), entries: [{ binding: 0, resource: t.tex.createView({ dimension: '2d', baseMipLevel: 0, mipLevelCount: 1 }) }] });\n\
\t\tpass2.setBindGroup(0, t.blitBG);\n\
\t\tpass2.draw(3);\n\
\t\tpass2.end();";
    text = replace_once(&text, a4, PRESENT_HOOK)
        .ok_or("Anchor 4 (present blit) not found in wgpu_worker.js")?;

    let a5 = "\t\t\tconst q = p + 32, d = S.ds; d.tex = u32[q]; d.mip = u32[q + 1]; d.slice = u32[q + 2]; d.fmt = u32[q + 3]; d.flags = u32[q + 4];";
    let hook5 = "\n\t\t\tif (d.tex) { const dt = objs.get(d.tex); \
if (dt && dt.kind === 'texture' && dt.desc.sampleCount === 1 && dt.format.startsWith('depth') && \
dt.desc.size.width >= 640 && dt.desc.size.height >= 360) { \
fpvMainDepthId = d.tex; if (dt.lastClearDepth !== undefined) fpvMainDepthClear = dt.lastClearDepth; } }";
    text = replace_once(&text, a5, &format!("{a5}{hook5}"))
        .ok_or("Anchor 5 (SET_RENDER_TARGETS) not found in wgpu_worker.js")?;

    Ok(text)
}

pub fn patch_game_js(raw: &[u8]) -> Vec<u8> {
    let needle = b"function wasm_module_int_js(name,defaultValue){";
    let guard = b"function wasm_module_int_js(name,defaultValue){if(defaultValue===1179670064)return 0;";
    if let Some(pos) = raw.windows(needle.len()).position(|w| w == needle) {
        let mut out = Vec::with_capacity(raw.len() + guard.len());
        out.extend_from_slice(&raw[..pos]);
        out.extend_from_slice(guard);
        out.extend_from_slice(&raw[pos + needle.len()..]);
        out
    } else {
        raw.to_vec()
    }
}

fn replace_once(haystack: &str, needle: &str, replacement: &str) -> Option<String> {
    let idx = haystack.find(needle)?;
    let mut out = String::with_capacity(haystack.len() + replacement.len());
    out.push_str(&haystack[..idx]);
    out.push_str(replacement);
    out.push_str(&haystack[idx + needle.len()..]);
    Some(out)
}
