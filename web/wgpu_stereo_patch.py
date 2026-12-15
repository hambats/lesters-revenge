"""In-memory WGSL Z-Buffer Stereo 3D Reprojection patch for wgpu_worker.js.

Reprojects GTA V's color + hardware depth buffer into Half-Width Side-by-Side
Stereo 3D inside present(), controlled live via BroadcastChannel('fpv-stereo').
Falls back seamlessly to 2D blit when stereo is off or before 3D depth exists.
"""
from __future__ import annotations

STEREO_STATE_SNIPPET = """
let fpvStereoEnabled = true, fpvStereoIpd = 1.0, fpvStereoConv = 0.02;
let fpvMainDepthId = 0, fpvMainDepthClear = 0.0;
let stereoBlit = null, stereoUbo = null, stereoSampler = null;
if (typeof BroadcastChannel !== 'undefined') {
	try {
		new BroadcastChannel('fpv-stereo').onmessage = (ev) => {
			const d = ev.data || {};
			if (typeof d.stereo === 'boolean') fpvStereoEnabled = d.stereo;
			if (typeof d.ipd === 'number' && Number.isFinite(d.ipd)) fpvStereoIpd = Math.max(0.0, Math.min(3.0, d.ipd));
			if (typeof d.conv === 'number' && Number.isFinite(d.conv)) fpvStereoConv = Math.max(-0.2, Math.min(0.2, d.conv));
		};
	} catch (_) {}
}
"""

STEREO_BLIT_FN = """
function makeStereoBlit() {
	const module = device.createShaderModule({ code: `
		struct StereoParams {
			p0: vec4f, // x=ipdStrength, y=convergence, z=reverseZ (1.0 or 0.0), w=maxShiftPx
			p1: vec4f, // x=srcW, y=srcH, z=outW, w=outH
		};
		@group(0) @binding(0) var src: texture_2d<f32>;
		@group(0) @binding(1) var depthTex: texture_depth_2d;
		@group(0) @binding(2) var<uniform> u: StereoParams;
		@group(0) @binding(3) var srcSampler: sampler;
		@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
			var p = array<vec2f, 3>(vec2f(-1, -1), vec2f(3, -1), vec2f(-1, 3));
			return vec4f(p[i], 0, 1);
		}
		fn depthToDisp(rawZ: f32) -> f32 {
			// Reverse-Z (GTA V D3D11): z_ndc = near / dist (near~0.15 -> ~1.0 at camera, ~0.0 at sky)
			// Closeness linear in 1/dist, clamped at 1m so UI/near-clip never blows up
			let linClose = select(clamp(1.0 - rawZ, 0.0, 0.35), clamp(rawZ, 0.0, 0.25), u.p0.z > 0.5);
			let maxShift = u.p0.w * u.p0.x;
			let shift = (linClose * 4.5 - u.p0.y) * maxShift;
			return clamp(shift, -maxShift, maxShift);
		}
		@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
			let outW = u.p1.z;
			let halfW = outW * 0.5;
			let isRight = pos.x >= halfW;
			let eyeSign = select(-1.0, 1.0, isRight);
			let localX = select(pos.x, pos.x - halfW, isRight);
			let srcX = (localX / max(1.0, halfW)) * u.p1.x;
			let srcY = clamp((pos.y / max(1.0, u.p1.w)) * u.p1.y, 0.0, u.p1.y - 1.0);
			let iy = i32(srcY);
			let maxIx = i32(u.p1.x) - 1;

			// 8-tap epipolar search with continuous sub-pixel disparity output
			var bestDisp = 0.0;
			var bestClose = -1.0;
			for (var step = 0; step < 8; step++) {
				let frac = f32(step) / 7.0;
				let probeShift = (frac * 2.0 - 0.5) * (u.p0.w * u.p0.x);
				let px = clamp(i32(round(srcX - eyeSign * probeShift)), 0, maxIx);
				let d = textureLoad(depthTex, vec2i(px, iy), 0);
				let disp = depthToDisp(d);
				let wantX = f32(px) + eyeSign * disp;
				let err = abs(wantX - srcX);
				let closeScore = select(1.0 - d, d, u.p0.z > 0.5);
				if (err < 3.4 && closeScore > bestClose) {
					bestClose = closeScore;
					bestDisp = disp;
				}
			}
			let centerD = textureLoad(depthTex, vec2i(clamp(i32(round(srcX)), 0, maxIx), iy), 0);
			if (bestClose < 0.0) {
				bestDisp = depthToDisp(centerD);
			}
			let sampleX = clamp(srcX - eyeSign * bestDisp, 0.5, u.p1.x - 0.5);
			let uv = vec2f(sampleX / u.p1.x, (srcY + 0.5) / u.p1.y);
			let texel = vec2f(1.0 / u.p1.x, 1.0 / u.p1.y);

			// Sub-pixel bilinear fetch + AMD FidelityFX RCAS sharpening (-0.18 when upscaling, -0.10 at native 1080p)
			let c = textureSampleLevel(src, srcSampler, uv, 0.0).rgb;
			let n = textureSampleLevel(src, srcSampler, uv + vec2f(0.0, -texel.y), 0.0).rgb;
			let s = textureSampleLevel(src, srcSampler, uv + vec2f(0.0,  texel.y), 0.0).rgb;
			let e = textureSampleLevel(src, srcSampler, uv + vec2f( texel.x, 0.0), 0.0).rgb;
			let w = textureSampleLevel(src, srcSampler, uv + vec2f(-texel.x, 0.0), 0.0).rgb;
			let mn = min(c, min(min(n, s), min(e, w)));
			let mx = max(c, max(max(n, s), max(e, w)));
			let amp = sqrt(clamp(min(mn, vec3f(1.0) - mx) / max(mx, vec3f(0.0001)), vec3f(0.0), vec3f(1.0)));
			let sharpStrength = select(-0.10, -0.18, u.p1.w > u.p1.y + 1.0);
			let wCas = amp * sharpStrength;
			let sharp = (c + (n + s + e + w) * wCas) / (vec3f(1.0) + 4.0 * wCas);
			return vec4f(clamp(sharp, vec3f(0.0), vec3f(1.0)), 1.0);
		}` });
	stereoBlit = device.createRenderPipeline({
		layout: 'auto',
		vertex: { module, entryPoint: 'vs' },
		fragment: { module, entryPoint: 'fs', targets: [{ format: canvasFormat }] },
	});
	stereoUbo = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
	stereoSampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' });
}
"""

PRESENT_HOOK = """		const dt = fpvStereoEnabled && fpvMainDepthId ? objs.get(fpvMainDepthId) : null;
		const canStereo = !!(dt && dt.kind === 'texture' && dt.tex && dt.format && dt.format.startsWith('depth')
			&& dt.desc.sampleCount === 1 && (dt.desc.usage & GPUTextureUsage.TEXTURE_BINDING)
			&& dt.desc.size.width === t.desc.size.width && dt.desc.size.height === t.desc.size.height);
		if (canStereo) {
			if (!stereoBlit) makeStereoBlit();
			const sw = t.desc.size.width, sh = t.desc.size.height;
			const revZ = fpvMainDepthClear <= 0.5 ? 1.0 : 0.0;
			const uData = new Float32Array([fpvStereoIpd, fpvStereoConv, revZ, sw * 0.016, sw, sh, canvas.width, canvas.height]);
			device.queue.writeBuffer(stereoUbo, 0, uData);
			if (!t.stereoBG || t.stereoBGTex !== dt.tex) {
				t.stereoBGTex = dt.tex;
				t.stereoBG = device.createBindGroup({
					layout: stereoBlit.getBindGroupLayout(0),
					entries: [
						{ binding: 0, resource: t.tex.createView({ dimension: '2d', baseMipLevel: 0, mipLevelCount: 1 }) },
						{ binding: 1, resource: dt.tex.createView({ dimension: '2d', baseMipLevel: 0, mipLevelCount: 1, aspect: 'depth-only' }) },
						{ binding: 2, resource: { buffer: stereoUbo } },
						{ binding: 3, resource: stereoSampler },
					],
				});
			}
			const pass2 = getEncoder().beginRenderPass({ colorAttachments: [{ view: canvasCtx.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store' }] });
			pass2.setPipeline(stereoBlit);
			pass2.setBindGroup(0, t.stereoBG);
			pass2.draw(3);
			pass2.end();
		} else {
			if (!blit) makeBlit();
			const pass2 = getEncoder().beginRenderPass({ colorAttachments: [{ view: canvasCtx.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store' }] });
			pass2.setPipeline(blit);
			if (!t.blitBG) t.blitBG = device.createBindGroup({ layout: blit.getBindGroupLayout(0), entries: [{ binding: 0, resource: t.tex.createView({ dimension: '2d', baseMipLevel: 0, mipLevelCount: 1 }) }] });
			pass2.setBindGroup(0, t.blitBG);
			pass2.draw(3);
			pass2.end();
		}"""


def patch_wgpu_worker(src: str) -> str:
    # Normalize CRLF -> LF internally so anchor matching is rock-solid
    text = src.replace("\r\n", "\n")

    a1 = "let canvas = null, canvasCtx = null, canvasFormat = null, blit = null, canvasConfigured = false;"
    if a1 not in text:
        raise ValueError("Anchor 1 (state vars) not found in wgpu_worker.js")
    text = text.replace(a1, a1 + "\n" + STEREO_STATE_SNIPPET.strip(), 1)

    a2 = "function clearDS(id, mip, slice, flags, depth, stencil) {\n\tconst t = objs.get(id);\n\tif (!t || t.kind !== 'texture') return;"
    if a2 not in text:
        raise ValueError("Anchor 2 (clearDS) not found in wgpu_worker.js")
    text = text.replace(a2, a2 + "\n\tif (flags & 1) t.lastClearDepth = depth;", 1)

    a3 = "function makeBlit() {"
    if a3 not in text:
        raise ValueError("Anchor 3 (makeBlit) not found in wgpu_worker.js")
    text = text.replace(a3, STEREO_BLIT_FN.strip() + "\n" + a3, 1)

    a6 = (
        "\t\tif (!canvasConfigured || canvas.width !== t.desc.size.width || canvas.height !== t.desc.size.height) {\n"
        "\t\t\tcanvas.width = t.desc.size.width; canvas.height = t.desc.size.height;\n"
        "\t\t\tcanvasCtx.configure({ device, format: canvasFormat, alphaMode: 'opaque' });\n"
        "\t\t\tcanvasConfigured = true;\n"
        "\t\t}"
    )
    if a6 not in text:
        raise ValueError("Anchor 6 (canvas resize) not found in wgpu_worker.js")
    r6 = (
        "\t\tconst wantW = fpvStereoEnabled ? Math.min(2560, Math.max(t.desc.size.width * 2, 1920)) : t.desc.size.width;\n"
        "\t\tconst wantH = fpvStereoEnabled ? Math.max(t.desc.size.height, 1080) : t.desc.size.height;\n"
        "\t\tif (!canvasConfigured || canvas.width !== wantW || canvas.height !== wantH) {\n"
        "\t\t\tcanvas.width = wantW; canvas.height = wantH;\n"
        "\t\t\tcanvasCtx.configure({ device, format: canvasFormat, alphaMode: 'opaque' });\n"
        "\t\t\tcanvasConfigured = true;\n"
        "\t\t}"
    )
    text = text.replace(a6, r6, 1)

    a4 = (
        "\t\tif (!blit) makeBlit();\n"
        "\t\tconst pass2 = getEncoder().beginRenderPass({ colorAttachments: [{ view: canvasCtx.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store' }] });\n"
        "\t\tpass2.setPipeline(blit);\n"
        "\t\tif (!t.blitBG) t.blitBG = device.createBindGroup({ layout: blit.getBindGroupLayout(0), entries: [{ binding: 0, resource: t.tex.createView({ dimension: '2d', baseMipLevel: 0, mipLevelCount: 1 }) }] });\n"
        "\t\tpass2.setBindGroup(0, t.blitBG);\n"
        "\t\tpass2.draw(3);\n"
        "\t\tpass2.end();"
    )
    if a4 not in text:
        raise ValueError("Anchor 4 (present blit) not found in wgpu_worker.js")
    text = text.replace(a4, PRESENT_HOOK, 1)

    a5 = "\t\t\tconst q = p + 32, d = S.ds; d.tex = u32[q]; d.mip = u32[q + 1]; d.slice = u32[q + 2]; d.fmt = u32[q + 3]; d.flags = u32[q + 4];"
    if a5 not in text:
        raise ValueError("Anchor 5 (SET_RENDER_TARGETS) not found in wgpu_worker.js")
    hook5 = (
        "\n\t\t\tif (d.tex) { const dt = objs.get(d.tex); "
        "if (dt && dt.kind === 'texture' && dt.desc.sampleCount === 1 && dt.format.startsWith('depth') && "
        "dt.desc.size.width >= 640 && dt.desc.size.height >= 360) { "
        "fpvMainDepthId = d.tex; if (dt.lastClearDepth !== undefined) fpvMainDepthClear = dt.lastClearDepth; } }"
    )
    text = text.replace(a5, a5 + hook5, 1)
    return text
