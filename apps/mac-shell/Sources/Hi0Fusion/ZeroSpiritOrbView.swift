import AppKit
import FusionCore
import SwiftUI
import WebKit

/// Mirrors `ORB_PRESET_DEFINITIONS` from `packages/protocol/src/desktop-customization.ts`.
enum OrbPreset: String, CaseIterable, Codable {
    case auto
    case ink
    case cloud
    case nebula
    case slate
    case cobalt
    case jade
    case amber

    struct Spec {
        let silhouette: String // "sphere" | "nebula"
        let bodyHex: String
        let accentHex: String
        let eyeHex: String
        let mist: Double
        let aura: Double
    }

    var displayName: String {
        switch self {
        case .auto: return "跟随主题"
        case .ink: return "墨黑"
        case .cloud: return "云白"
        case .nebula: return "星环"
        case .slate: return "静岩"
        case .cobalt: return "深钴"
        case .jade: return "青瓷"
        case .amber: return "暖琥珀"
        }
    }

    func resolvedSpec(isDark: Bool) -> Spec {
        switch self {
        case .auto:
            return isDark ? OrbPreset.ink.resolvedSpec(isDark: true) : OrbPreset.cloud.resolvedSpec(isDark: false)
        case .ink:
            return Spec(silhouette: "sphere", bodyHex: "#07080d", accentHex: "#2c3244", eyeHex: "#ffffff", mist: 0.58, aura: 0)
        case .cloud:
            return Spec(silhouette: "sphere", bodyHex: "#ffffff", accentHex: "#d6dfee", eyeHex: "#0d1017", mist: 0.58, aura: 0)
        case .nebula:
            return Spec(silhouette: "nebula", bodyHex: "#07080d", accentHex: "#5c9eff", eyeHex: "#ffffff", mist: 0.58, aura: 0.24)
        case .slate:
            return Spec(silhouette: "sphere", bodyHex: "#293140", accentHex: "#7a8ca8", eyeHex: "#f8fafc", mist: 0.52, aura: 0.14)
        case .cobalt:
            return Spec(silhouette: "sphere", bodyHex: "#132a52", accentHex: "#5c9eff", eyeHex: "#f4f9ff", mist: 0.56, aura: 0.24)
        case .jade:
            return Spec(silhouette: "sphere", bodyHex: "#e7f2ed", accentHex: "#72b89e", eyeHex: "#102620", mist: 0.56, aura: 0.18)
        case .amber:
            return Spec(silhouette: "sphere", bodyHex: "#fbf1e2", accentHex: "#e5a454", eyeHex: "#24180c", mist: 0.52, aura: 0.20)
        }
    }
}

/// Legacy mood token preserved for `MockAgent` compatibility; mapped onto L2/L3.
enum ZeroOrbMood: String, Equatable {
    case dormant
    case idle
    case sleep
    case composing
    case speaking
    case thinking
    case scanning
    case acting
    case needsYou = "needs_you"
    case error
}

// MARK: - Lightweight static SwiftUI Avatar (matches AgentAvatar.tsx)

/// Instant, zero-WebView static Spirit Orb avatar used for fallback before
/// WebGL first-paint and context swatches.
struct AgentAvatarView: View {
    var preset: OrbPreset
    var isDark: Bool = true
    var size: CGFloat = 28

    var body: some View {
        let spec = preset.resolvedSpec(isDark: isDark)
        let bodyCol = Color(hex: spec.bodyHex)
        let accentCol = Color(hex: spec.accentHex)
        let eyeCol = Color(hex: spec.eyeHex)
        let isLight = Color.perceivedLuma(hex: spec.bodyHex) > 0.55

        ZStack {
            Circle()
                .fill(RadialGradient(
                    colors: [isLight ? .white : accentCol.opacity(0.45), bodyCol, isLight ? accentCol.opacity(0.75) : bodyCol],
                    center: UnitPoint(x: 0.36, y: 0.28),
                    startRadius: 0,
                    endRadius: size * 0.65
                ))

            if spec.silhouette == "nebula" {
                Path { p in
                    p.move(to: CGPoint(x: size * 0.10, y: size * 0.61))
                    p.addQuadCurve(to: CGPoint(x: size * 0.91, y: size * 0.49), control: CGPoint(x: size * 0.51, y: size * 0.77))
                }
                .stroke(Color(red: 0.47, green: 0.81, blue: 1.0).opacity(0.8), style: StrokeStyle(lineWidth: max(1.4, size * 0.06), lineCap: .round))
            }

            // 3D floating capsule eyes (|  |)
            HStack(spacing: size * 0.14) {
                Capsule().fill(eyeCol).frame(width: size * 0.088, height: size * 0.16)
                Capsule().fill(eyeCol).frame(width: size * 0.088, height: size * 0.16)
            }
            .shadow(color: isLight ? Color.black.opacity(0.22) : Color(red: 0.55, green: 0.82, blue: 1.0).opacity(0.35), radius: size * 0.04, x: 0, y: size * 0.03)

            Circle()
                .strokeBorder(isLight ? Color.black.opacity(0.14) : Color.white.opacity(0.12), lineWidth: 1)
        }
        .frame(width: size, height: size)
        .clipShape(Circle())
    }
}

// MARK: - Live WebGL ZeroSpiritOrb (3-Layer Orthogonal State Machine + 2-pass shader)

/// Click-through transparent WKWebView hosting the real ZeroSpiritOrb shaders
/// and 3D floating eyes. Gaze updates are pushed from `CapsuleController`'s
/// 30 Hz poll so Zero's eyes follow your macOS cursor across the screen.
final class ZeroOrbWebView: WKWebView {
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
    override var acceptsFirstResponder: Bool { false }
}

@MainActor
final class ZeroOrbBridge: ObservableObject {
    weak var webView: ZeroOrbWebView?
    @Published var ready = false

    private var lastL1Tasks: [OrbL1Task] = []
    private var lastL2State: OrbL2State = .idle
    private var lastL3Override: OrbL3Override = .none
    private var lastPreset: OrbPreset = .ink
    private var lastDark = true
    private var lastHovered = false
    private var lastVoiceLevel: Double = 0

    func sync(
        l1Tasks: [OrbL1Task],
        l2State: OrbL2State,
        l3Override: OrbL3Override,
        preset: OrbPreset,
        isDark: Bool,
        hovered: Bool,
        voiceLevel: Double = 0
    ) {
        lastL1Tasks = Array(l1Tasks.prefix(TaskSlotAllocator.maxConcurrentTasks))
        lastL2State = l2State
        lastL3Override = l3Override
        lastPreset = preset
        lastDark = isDark
        lastHovered = hovered
        lastVoiceLevel = max(0, min(1, voiceLevel))
        pushState()
    }

    func pushState() {
        guard ready, let webView else { return }
        let spec = lastPreset.resolvedSpec(isDark: lastDark)
        let paddedColors: [String] = (0 ..< 3).map { idx in
            if idx < lastL1Tasks.count {
                return lastL1Tasks[idx].colorHex
            }
            return OrbTaskSlot(rawValue: idx)?.colorHex ?? "#4FD1D9"
        }
        let colorArrayJS = paddedColors.map { "'\($0)'" }.joined(separator: ",")
        let js = """
        window.__hi0Orb && window.__hi0Orb.update({
          l1Count:\(lastL1Tasks.count),
          l1Colors:[\(colorArrayJS)],
          l2:'\(lastL2State.rawValue)',
          l3:'\(lastL3Override.rawValue)',
          hovered:\(lastHovered ? "true" : "false"),
          dark:\(lastDark ? "true" : "false"),
          voiceLevel:\(String(format: "%.3f", lastVoiceLevel)),
          silhouette:'\(spec.silhouette)',
          bodyColor:'\(spec.bodyHex)',
          accentColor:'\(spec.accentHex)',
          eyeColor:'\(spec.eyeHex)',
          mist:\(spec.mist),
          aura:\(spec.aura)
        });
        """
        webView.evaluateJavaScript(js, completionHandler: nil)
    }

    /// Push cursor delta relative to the orb's screen center (in AppKit points;
    /// y is flipped so positive dy means downward on screen).
    func pushGaze(dx: CGFloat, dyDown: CGFloat) {
        guard ready, let webView else { return }
        webView.evaluateJavaScript("window.__hi0Orb && window.__hi0Orb.gaze(\(Int(dx)),\(Int(dyDown)));", completionHandler: nil)
    }

    /// Briefly glances toward a newly presented window (~900ms) while keeping
    /// the orb anchored in its docked corner, then returns to cursor tracking.
    func glance(dx: CGFloat, dyDown: CGFloat, duration: TimeInterval = 0.9) {
        guard ready, let webView else { return }
        let ms = max(200, Int(duration * 1000))
        webView.evaluateJavaScript("window.__hi0Orb && window.__hi0Orb.glance(\(Int(dx)),\(Int(dyDown)),\(ms));", completionHandler: nil)
    }

    /// Emits a shader wake surge on spring emergence from standby.
    func triggerWakePulse() {
        guard ready, let webView else { return }
        webView.evaluateJavaScript("window.__hi0Orb && window.__hi0Orb.wakePulse();", completionHandler: nil)
    }
}

struct ZeroSpiritOrbView: View {
    var l1Tasks: [OrbL1Task]
    var l2State: OrbL2State
    var l3Override: OrbL3Override
    var preset: OrbPreset
    var isDark: Bool
    var hovered: Bool
    var voiceLevel: Double = 0
    var size: CGFloat = 38
    @ObservedObject var bridge: ZeroOrbBridge

    var body: some View {
        // The WebGL shader draws the sphere at radius 0.456 of the quad, leaving
        // ~1.86x headroom for the L1 outer ring, bottom ink-mist blur, and 360° aura.
        let canvasSide = size * 1.86
        ZStack {
            if !bridge.ready {
                AgentAvatarView(preset: preset, isDark: isDark, size: size)
            }
            ZeroOrbRepresentable(
                l1Tasks: l1Tasks,
                l2State: l2State,
                l3Override: l3Override,
                preset: preset,
                isDark: isDark,
                hovered: hovered,
                voiceLevel: voiceLevel,
                bridge: bridge
            )
            .frame(width: canvasSide, height: canvasSide)
            .opacity(bridge.ready ? 1 : 0)
        }
        .frame(width: size, height: size)
        .allowsHitTesting(false)
    }
}

private struct ZeroOrbRepresentable: NSViewRepresentable {
    var l1Tasks: [OrbL1Task]
    var l2State: OrbL2State
    var l3Override: OrbL3Override
    var preset: OrbPreset
    var isDark: Bool
    var hovered: Bool
    var voiceLevel: Double
    let bridge: ZeroOrbBridge

    func makeCoordinator() -> Coordinator { Coordinator(bridge: bridge) }

    func makeNSView(context: Context) -> ZeroOrbWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        let ucc = WKUserContentController()
        ucc.add(context.coordinator, name: "orbReady")
        config.userContentController = ucc

        let wv = ZeroOrbWebView(frame: .zero, configuration: config)
        wv.setValue(false, forKey: "drawsBackground")
        wv.wantsLayer = true
        wv.layer?.backgroundColor = NSColor.clear.cgColor
        bridge.webView = wv
        wv.loadHTMLString(ZeroOrbHTML.document, baseURL: nil)
        return wv
    }

    func updateNSView(_ nsView: ZeroOrbWebView, context: Context) {
        bridge.sync(
            l1Tasks: l1Tasks,
            l2State: l2State,
            l3Override: l3Override,
            preset: preset,
            isDark: isDark,
            hovered: hovered,
            voiceLevel: voiceLevel
        )
    }

    final class Coordinator: NSObject, WKScriptMessageHandler {
        let bridge: ZeroOrbBridge
        init(bridge: ZeroOrbBridge) { self.bridge = bridge }

        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.name == "orbReady" else { return }
            MainActor.assumeIsolated {
                bridge.ready = true
                bridge.pushState()
            }
        }
    }
}

// MARK: - Self-contained 3-Layer Orthogonal ZeroSpiritOrb WebGL + SVG 3D Eyes HTML

private enum ZeroOrbHTML {
    static let document: String = """
    <!doctype html>
    <html><head><meta charset="utf-8"><style>
    html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:transparent!important;-webkit-user-select:none;user-select:none}
    .zero-orb{position:relative;width:100%;height:100%;display:grid;place-items:center;isolation:isolate}
    .zero-orb__canvas,.zero-orb__svg{position:absolute;inset:0;width:100%;height:100%;display:block;pointer-events:none}
    .zero-orb__svg{z-index:2;overflow:visible}
    </style></head><body>
    <span class="zero-orb" id="root">
      <canvas class="zero-orb__canvas" id="gl"></canvas>
      <svg class="zero-orb__svg" viewBox="0 0 100 100" overflow="visible">
        <defs><filter id="eb" x="-60%" y="-60%" width="220%" height="220%"><feGaussianBlur stdDeviation="1.35"/></filter></defs>
        <g id="shG" filter="url(#eb)" style="opacity:0.72">
          <rect id="shL" x="40.12" y="46.40" width="6.48" height="9.22" rx="3.24" ry="3.24" fill="rgba(140,210,255,0.30)"/>
          <rect id="shR" x="54.02" y="46.40" width="6.48" height="9.22" rx="3.24" ry="3.24" fill="rgba(140,210,255,0.30)"/>
          <path id="shPL" fill="none" stroke="rgba(140,210,255,0.30)" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" style="display:none"/>
          <path id="shPR" fill="none" stroke="rgba(140,210,255,0.30)" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" style="display:none"/>
        </g>
        <g id="openG">
          <rect id="eyeL" x="39.99" y="45.42" width="6.12" height="8.78" rx="3.06" ry="3.06" fill="#ffffff"/>
          <rect id="eyeR" x="53.89" y="45.42" width="6.12" height="8.78" rx="3.06" ry="3.06" fill="#ffffff"/>
        </g>
        <g id="pathG" style="display:none">
          <path id="pathL" fill="none" stroke="#ffffff" stroke-width="1.95" stroke-linecap="round" stroke-linejoin="round"/>
          <path id="pathR" fill="none" stroke="#ffffff" stroke-width="1.95" stroke-linecap="round" stroke-linejoin="round"/>
        </g>
      </svg>
    </span>
    <script>
    (function(){
      const VERT=`attribute vec2 aPos;varying vec2 vUv;void main(){vUv=aPos*0.5+0.5;gl_Position=vec4(aPos,0.0,1.0);}`;
      const FRAG_SCENE=`
      precision highp float;
      varying vec2 vUv;
      uniform float uTime; uniform vec3 uRot; uniform float uEnergy; uniform float uError; uniform float uDark;
      uniform vec3 uBodyColor; uniform vec3 uAccentColor; uniform float uMist; uniform float uAura; uniform float uNebula;
      uniform float uNeedsYou; uniform float uListen; uniform float uGuard; uniform float uSpeak; uniform float uSleep;
      uniform float uVoice; uniform vec3 uBands;
      uniform float uTaskCount; uniform vec3 uTaskColors[3];
      float hash(vec2 p){return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5453123);}
      float noise(vec2 p){vec2 i=floor(p);vec2 f=fract(p);vec2 u=f*f*(3.0-2.0*f);return mix(mix(hash(i),hash(i+vec2(1.0,0.0)),u.x),mix(hash(i+vec2(0.0,1.0)),hash(i+vec2(1.0,1.0)),u.x),u.y);}
      float fbm(vec2 p){float v=0.0,a=0.5;mat2 m=mat2(0.80,-0.60,0.60,0.80);for(int i=0;i<3;i++){v+=a*noise(p);p=m*p*2.02+vec2(1.7,9.2);a*=0.5;}return v;}
      vec2 rotCCW(vec2 v,float a){float c=cos(a),s=sin(a);return vec2(v.x*c-v.y*s,v.x*s+v.y*c);}
      void main(){
        vec2 p=vUv*2.0-1.0; p.y-=0.025;
        vec2 pr=rotCCW(p,uRot.z);
        float t=uTime; float energy=uEnergy;
        float nyCycle=fract(t*0.72);
        float nb1=(nyCycle-0.13)/0.055; float nb2=(nyCycle-0.29)/0.065;
        float nyBeat=(exp(-nb1*nb1)+0.65*exp(-nb2*nb2))*uNeedsYou;
        float specialBeat=1.0+nyBeat*0.016+uVoice*0.024+uSpeak*0.018*sin(t*6.4);
        float pulse=(1.0+sin(t*(1.05+energy*0.80))*(0.009+0.006*energy))*specialBeat;
        vec2 bodyPivot=vec2(sin(uRot.x)*0.044,-sin(uRot.y)*0.034)*pulse;
        vec2 qCenter=pr-bodyPivot;
        float lowerMask=smoothstep(0.14,-0.56,qCenter.y);
        float turbSpeed=1.0+0.70*uSpeak+0.85*uError+0.60*uVoice-0.55*uSleep-0.25*uGuard;
        float mistScale=(0.26+0.95*uMist+0.30*uVoice)*(1.0-0.30*uSleep);
        float breathX=(fbm(qCenter*2.1+vec2(t*0.28*turbSpeed,-t*0.23*turbSpeed))-0.5)*0.042*lowerMask*mistScale;
        float breathY=(fbm(qCenter*2.0+vec2(-t*0.20*turbSpeed,t*0.30*turbSpeed)+3.7)-0.5)*0.038*lowerMask*mistScale;
        vec2 qBody=qCenter-vec2(breathX,breathY);
        float R=mix(0.456,0.422,uNebula)*pulse;
        float rPure=length(qCenter);
        float sdfPure=rPure-R;
        float inkWisp=(fbm(qBody*3.3+vec2(t*0.24*turbSpeed,-t*0.28*turbSpeed))-0.5)*0.028*lowerMask*lowerMask*mistScale;
        float sdfBody=length(qBody)+inkWisp-R;
        float edgeWidth=mix(0.015,0.026+0.070*uMist,lowerMask);
        float bodyAlpha=1.0-smoothstep(-edgeWidth*0.65,edgeWidth*0.85,sdfBody);
        float luma=dot(uBodyColor,vec3(0.2126,0.7152,0.0722));
        float isLight=smoothstep(0.45,0.62,luma);
        vec2 normXY=clamp(qBody/max(R,0.001),-0.99,0.99);
        float nz=sqrt(max(0.005,1.0-dot(normXY,normXY)));
        vec3 worldN=normalize(vec3(normXY.x,normXY.y,nz));
        vec3 lightDir=normalize(vec3(-0.28+sin(uRot.x)*0.22,0.50-sin(uRot.y)*0.20,0.82));
        float diff=clamp(dot(worldN,lightDir),0.0,1.0);
        float fresnel=pow(max(0.0,1.0-nz),2.1);
        vec3 lightBelly=mix(mix(vec3(0.912,0.930,0.958),uBodyColor*0.93,uAura),uAccentColor,0.14+uAura*0.12);
        vec3 lightShaded=mix(lightBelly,uBodyColor,smoothstep(0.04,0.85,diff));
        vec3 darkShaded=uBodyColor+mix(vec3(0.09,0.105,0.145),uAccentColor*0.44,0.55)*pow(max(0.0,diff),2.1)*(0.72+0.28*energy)+mix(vec3(0.26,0.30,0.38),uAccentColor,0.4+uAura*0.3)*fresnel*max(uDark,uAura)*0.32;
        vec3 bodyCol=mix(darkShaded,lightShaded,isLight);
        vec3 cCyan=vec3(0.16,0.82,0.96); vec3 cBlue=vec3(0.24,0.54,0.98); vec3 cViolet=vec3(0.56,0.38,0.98);
        vec3 cMagenta=vec3(0.92,0.32,0.64); vec3 cMint=vec3(0.22,0.86,0.74);
        float angle=atan(qCenter.y+0.0001,qCenter.x);
        float warp1=fbm(qCenter*2.4+vec2(t*0.26,-t*0.20));
        float warp2=fbm(qCenter*2.3+vec2(-t*0.18,t*0.24)+5.1);
        float backRingBand=0.0,frontRingBand=0.0,ringStream=0.5;
        if(uNebula>0.01){
          float bankAngle=-0.25-uRot.x*0.22;
          vec2 qRing=rotCCW(qBody-vec2(0.0,-0.042),bankAngle);
          float pitchSquash=clamp(2.65-sin(uRot.y)*0.95,1.65,3.8);
          vec2 eCoord=vec2(qRing.x*0.72,qRing.y*pitchSquash);
          float rOrbit=length(eCoord); float orbitAng=atan(eCoord.y+0.0001,eCoord.x);
          float ringTurb=(fbm(vec2(cos(orbitAng),sin(orbitAng))*2.3+vec2(t*0.32,-t*0.26))-0.5)*0.036;
          float ringTargetR=(0.492+0.016*uVoice)*pulse;
          float dRing=max(0.0,abs(rOrbit-ringTargetR+ringTurb)-(0.016+0.007*uVoice)*pulse);
          float ringSpread=0.042+0.016*uVoice;
          float streamVel=1.05+2.0*energy;
          ringStream=0.5+0.5*cos(orbitAng*2.0-t*streamVel+warp1*1.4);
          float dRingN=dRing/ringSpread;
          float ringGlow=exp(-dRingN*dRingN)*(0.62+0.58*ringStream)*uNebula;
          backRingBand=ringGlow*smoothstep(-0.04,0.07,qRing.y);
          frontRingBand=ringGlow*smoothstep(0.05,-0.07,qRing.y);
        }

        // L1: Orthogonal outer colored ring (0..3 concurrent slots, smooth feathered sector transitions)
        float l1Presence=smoothstep(0.0,0.35,uTaskCount);
        float l1RingA=0.0;
        vec3 l1RingCol=uTaskColors[0];
        if(l1Presence>0.002){
          float ringR=R+0.072;
          float dL1=max(0.0,abs(rPure-ringR)-0.011);
          float dL1N=dL1/0.026;
          float rotAng=angle-t*1.15;
          float phase=fract(rotAng/6.2831853);
          float shimmer=0.80+0.20*sin(rotAng*2.0+warp1*1.2);
          vec3 col1=uTaskColors[0];
          float q0=pow(0.5+0.5*cos((phase-0.25)*6.2831853),4.0);
          float q1=pow(0.5+0.5*cos((phase-0.75)*6.2831853),4.0);
          vec3 col2=(uTaskColors[0]*q0+uTaskColors[1]*q1)/max(0.0001,q0+q1);
          float k0=pow(0.5+0.5*cos((phase-0.1667)*6.2831853),4.0);
          float k1=pow(0.5+0.5*cos((phase-0.5000)*6.2831853),4.0);
          float k2=pow(0.5+0.5*cos((phase-0.8333)*6.2831853),4.0);
          vec3 col3=(uTaskColors[0]*k0+uTaskColors[1]*k1+uTaskColors[2]*k2)/max(0.0001,k0+k1+k2);
          float m12=smoothstep(1.0,2.0,uTaskCount);
          float m23=smoothstep(2.0,3.0,uTaskCount);
          l1RingCol=mix(mix(col1,col2,m12),col3,m23);
          l1RingA=exp(-dL1N*dL1N)*(0.74+0.24*shimmer)*l1Presence;
        }

        float idleSuppression=(1.0-0.82*uSleep)*(1.0-uNeedsYou*0.92)*(1.0-uError*0.92)*(1.0-uListen*0.72)*(1.0-uSpeak*0.78)*(1.0-uGuard*0.65);
        float lowerEnv=smoothstep(0.12,-0.44,qCenter.y);
        vec2 dispAxis=rotCCW(vec2(-0.72,0.48),sin(t*0.34)*0.45);
        float dIdleCool=abs(sdfBody+dot(dispAxis,vec2(0.022,-0.018))+(warp1-0.5)*0.028)/0.058;
        float dIdleWarm=abs(sdfBody-dot(dispAxis,vec2(0.020,-0.016))+(warp2-0.5)*0.032)/0.064;
        float idleCoolA=(exp(-dIdleCool*dIdleCool)*lowerEnv*0.34+backRingBand*0.52)*idleSuppression;
        float idleWarmA=(exp(-dIdleWarm*dIdleWarm)*lowerEnv*0.32+backRingBand*0.42)*idleSuppression;

        float dOut360=max(0.0,sdfPure+0.008)+(warp1-0.5)*0.014;
        float spread360=0.084+0.034*uVoice+0.018*nyBeat;
        float dN1=dOut360/spread360; float dN2=max(0.0,sdfPure)/(spread360*1.72);
        float haloField360=exp(-dN1*dN1)+exp(-dN2*dN2)*0.42+backRingBand*0.65;

        // L2: listening & speaking voice-reactive dispersion
        float listenFlow=0.5+0.5*sin(angle-t*1.2);
        vec3 baseListenCol=mix(cBlue,cCyan,listenFlow);
        float baseListenA=haloField360*(0.38+0.28*uVoice)*uListen;

        // L2: narration_guard calm subtle rim (zero reply pulses)
        vec3 guardCol=mix(vec3(0.32,0.58,0.78),cCyan,0.35);
        float guardA=haloField360*0.18*uGuard;

        vec2 dirLow=vec2(cos(-2.15+sin(t*1.2)*0.16),sin(-2.15+sin(t*1.2)*0.16));
        vec2 dirMid=vec2(cos(-1.57+sin(t*1.5)*0.12),sin(-1.57+sin(t*1.5)*0.12));
        vec2 dirHigh=vec2(cos(-0.99+cos(t*1.3)*0.16),sin(-0.99+cos(t*1.3)*0.16));
        vec2 qDir=normalize(qCenter+vec2(0.0,0.0001));
        float angLow=pow(max(0.0,dot(qDir,dirLow)),2.6);
        float angMid=pow(max(0.0,dot(qDir,dirMid)),2.3);
        float angHigh=pow(max(0.0,dot(qDir,dirHigh)),2.6);
        float spLow=0.066+0.110*uBands.x*uVoice;
        float spMid=0.072+0.132*uBands.y*uVoice;
        float spHigh=0.066+0.110*uBands.z*uVoice;
        float rGlow=max(0.0,sdfBody+0.020)+(warp1-0.5)*0.022;
        float voiceEnv=max(uListen,uSpeak)*(1.0-uGuard);
        float aLow=exp(-pow(rGlow/spLow,2.0))*angLow*(0.20+0.82*uBands.x*uVoice)*voiceEnv;
        float aMid=exp(-pow(rGlow/spMid,2.0))*angMid*(0.24+0.90*uBands.y*uVoice)*voiceEnv;
        float aHigh=exp(-pow(rGlow/spHigh,2.0))*angHigh*(0.20+0.82*uBands.z*uVoice)*voiceEnv;
        vec3 colLow=mix(cViolet,cMagenta,0.42);
        vec3 colMid=mix(cCyan,cMint,0.45);
        vec3 colHigh=mix(cBlue,cViolet,0.55);
        float innerDepth=smoothstep(-0.22-0.12*uVoice,0.02,sdfBody)*smoothstep(0.06,-0.46,qCenter.y);
        float innerScale=mix(0.62,0.42,isLight)*innerDepth;
        bodyCol=mix(bodyCol,colLow,clamp(aLow*innerScale,0.0,0.46));
        bodyCol=mix(bodyCol,colMid,clamp(aMid*innerScale,0.0,0.52));
        bodyCol=mix(bodyCol,colHigh,clamp(aHigh*innerScale,0.0,0.46));

        float speakWave=0.5+0.5*sin(angle*2.0-t*3.1+warp1*1.1);
        vec3 speakCol=mix(cMint,vec3(0.38,0.86,1.0),speakWave);
        float speakA=haloField360*(0.48+0.38*uVoice+0.14*speakWave)*uSpeak;

        // L3: needs_you (#FBBF24) strictly overrides error (#F06A6A)
        float ambWave=0.5+0.5*sin(angle-t*0.9+warp2);
        vec3 amberCol=mix(vec3(0.984,0.749,0.141),vec3(1.0,0.84,0.34),ambWave);
        float amberA=haloField360*(0.72+0.34*nyBeat)*uNeedsYou;

        float errPulse=0.76+0.24*sin(t*5.2);
        vec3 errCol=mix(vec3(0.941,0.416,0.416),vec3(0.98,0.52,0.52),0.5+0.5*cos(angle+warp1));
        float errA=haloField360*(0.80*errPulse)*uError*(1.0-uNeedsYou);

        // L3 overrides L1 ring tint when active
        l1RingCol=mix(l1RingCol,amberCol,clamp(uNeedsYou,0.0,1.0));
        l1RingCol=mix(l1RingCol,errCol,clamp(uError*(1.0-uNeedsYou),0.0,1.0));

        float rim360=smoothstep(-0.055,0.008,sdfBody)*(0.35+0.65*fresnel);
        float rimScale=mix(0.46,0.22,isLight)*rim360;
        bodyCol=mix(bodyCol,baseListenCol,clamp(baseListenA*rimScale,0.0,0.22));
        bodyCol=mix(bodyCol,guardCol,clamp(guardA*rimScale,0.0,0.16));
        bodyCol=mix(bodyCol,speakCol,clamp(speakA*rimScale*1.15,0.0,0.34));
        bodyCol=mix(bodyCol,l1RingCol,clamp(l1RingA*rimScale*1.10,0.0,0.36));
        bodyCol=mix(bodyCol,amberCol,clamp(amberA*rimScale*1.35,0.0,0.48));
        bodyCol=mix(bodyCol,errCol,clamp(errA*rimScale*1.40,0.0,0.52));

        float lowerKiss=smoothstep(-0.08,0.02,sdfBody)*lowerMask*mix(0.45,0.24,isLight);
        bodyCol=mix(bodyCol,cCyan,clamp(idleCoolA*lowerKiss,0.0,0.26));
        bodyCol=mix(bodyCol,cViolet,clamp(idleWarmA*lowerKiss,0.0,0.26));

        if(frontRingBand>0.004){
          vec3 ringPalette=mix(mix(cBlue,cCyan,ringStream),mix(cViolet,cMagenta,1.0-ringStream),0.46);
          ringPalette=mix(ringPalette,vec3(0.86,0.96,1.0),pow(max(0.0,ringStream),3.0)*0.40);
          ringPalette=mix(ringPalette,l1RingCol,l1Presence*0.55);
          ringPalette=mix(ringPalette,amberCol,uNeedsYou*0.88);
          ringPalette=mix(ringPalette,errCol,uError*(1.0-uNeedsYou)*0.88);
          bodyCol=mix(bodyCol,ringPalette,clamp(frontRingBand*(0.58+0.32*energy)*(1.0-0.35*uSleep),0.0,0.86));
        }

        vec3 livingPremul=colLow*(aLow*0.82)+colMid*(aMid*0.85)+colHigh*(aHigh*0.82);
        float livingAlpha=aLow*0.74+aMid*0.76+aHigh*0.74;
        vec3 haloPremul=
          mix(cBlue,cCyan,0.55)*(idleCoolA*0.62)+
          mix(cViolet,cMagenta,0.45)*(idleWarmA*0.62)+
          baseListenCol*(baseListenA*0.72)+
          guardCol*(guardA*0.60)+
          speakCol*(speakA*0.78)+
          livingPremul+
          l1RingCol*(l1RingA*0.86)+
          amberCol*(amberA*0.88)+
          errCol*(errA*0.88);
        float haloAlpha=clamp(
          idleCoolA*0.55+idleWarmA*0.55+baseListenA*0.66+guardA*0.52+
          speakA*0.72+livingAlpha+l1RingA*0.82+amberA*0.84+errA*0.84,
          0.0,0.96
        );
        vec3 outPremul=bodyCol*bodyAlpha+haloPremul*(1.0-bodyAlpha);
        float outAlpha=clamp(bodyAlpha+haloAlpha*(1.0-bodyAlpha),0.0,1.0);
        gl_FragColor=vec4(outPremul,outAlpha);
      }`;
      const FRAG_BLUR=`
      precision highp float; varying vec2 vUv;
      uniform sampler2D uTex; uniform float uTime; uniform float uRoll; uniform float uEnergy; uniform float uMist;
      float hash(vec2 p){return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5453123);}
      float noise(vec2 p){vec2 i=floor(p);vec2 f=fract(p);vec2 u=f*f*(3.0-2.0*f);return mix(mix(hash(i),hash(i+vec2(1.0,0.0)),u.x),mix(hash(i+vec2(0.0,1.0)),hash(i+vec2(1.0,1.0)),u.x),u.y);}
      vec2 rotCCW(vec2 v,float a){float c=cos(a),s=sin(a);return vec2(v.x*c-v.y*s,v.x*s+v.y*c);}
      void main(){
        vec2 p=vUv*2.0-1.0; p.y-=0.025; vec2 pr=rotCCW(p,uRoll);
        float edgeGuard=1.0-smoothstep(0.86,0.995,length(vUv*2.0-1.0));
        float mistMod=noise(pr*2.8+vec2(uTime*0.20,-uTime*0.26));
        float verticalWeight=smoothstep(0.18,-0.54,pr.y);
        float blurWeight=clamp(verticalWeight+(mistMod-0.5)*0.13*verticalWeight,0.0,1.0);
        if(blurWeight<0.002){gl_FragColor=texture2D(uTex,vUv)*edgeGuard;return;}
        float maxRadius=mix(0.006,0.114,uMist)+0.015*uEnergy*uMist;
        float radius=maxRadius*(blurWeight*blurWeight);
        const float GOLDEN=2.39996323;
        vec4 acc=texture2D(uTex,vUv)*1.55; float wSum=1.55;
        for(int i=1;i<=22;i++){
          float fi=float(i); float frac=sqrt(fi/22.0); float ang=fi*GOLDEN+uTime*0.10;
          vec2 off=vec2(cos(ang),sin(ang))*(frac*radius); off.y-=blurWeight*0.0082*uMist*frac;
          float w=exp(-frac*frac*2.10);
          acc+=texture2D(uTex,clamp(vUv+off,vec2(0.002),vec2(0.998)))*w; wSum+=w;
        }
        gl_FragColor=(acc/wSum)*edgeGuard;
      }`;

      function hexRgb(h){const c=(h||'#07080d').replace('#','');return[parseInt(c.slice(0,2),16)/255,parseInt(c.slice(2,4),16)/255,parseInt(c.slice(4,6),16)/255];}
      function luma(h){const[r,g,b]=hexRgb(h);return 0.2126*r+0.7152*g+0.0722*b;}
      function rot3(x,y,z,yaw,pitch,roll){
        const cy=Math.cos(yaw),sy=Math.sin(yaw),x1=x*cy+z*sy,y1=y,z1=-x*sy+z*cy;
        const cp=Math.cos(pitch),sp=Math.sin(pitch),x2=x1,y2=y1*cp-z1*sp,z2=y1*sp+z1*cp;
        const cr=Math.cos(roll),sr=Math.sin(roll);
        return{x:x2*cr+y2*sr,y:-x2*sr+y2*cr,z:z2};
      }
      function setCap(el,cx,cy,rx,ry,deg){
        const w=rx*2,h=ry*2,cr=Math.min(w,h)*0.5;
        el.setAttribute('x',(cx-w/2).toFixed(2)); el.setAttribute('y',(cy-h/2).toFixed(2));
        el.setAttribute('width',w.toFixed(2)); el.setAttribute('height',h.toFixed(2));
        el.setAttribute('rx',cr.toFixed(2)); el.setAttribute('ry',cr.toFixed(2));
        el.setAttribute('transform',`rotate(${deg.toFixed(2)} ${cx.toFixed(2)} ${cy.toFixed(2)})`);
      }
      function sleepPath(cx,cy,hw){return `M ${(cx-hw).toFixed(2)} ${(cy-0.4).toFixed(2)} A ${hw.toFixed(2)} 2.75 0 0 0 ${(cx+hw).toFixed(2)} ${(cy-0.4).toFixed(2)}`;}
      function chevPath(cx,cy,w,h,d){const xo=cx-d*w*0.52,xt=cx+d*w*0.52;return `M ${xo.toFixed(2)} ${(cy-h).toFixed(2)} L ${xt.toFixed(2)} ${cy.toFixed(2)} L ${xo.toFixed(2)} ${(cy+h).toFixed(2)}`;}

      const canvas=document.getElementById('gl');
      const gl=canvas.getContext('webgl',{alpha:true,antialias:true,premultipliedAlpha:true,powerPreference:'low-power'});
      function mkProg(vs,fs){
        const s1=gl.createShader(gl.VERTEX_SHADER);gl.shaderSource(s1,vs);gl.compileShader(s1);
        const s2=gl.createShader(gl.FRAGMENT_SHADER);gl.shaderSource(s2,fs);gl.compileShader(s2);
        const p=gl.createProgram();gl.attachShader(p,s1);gl.attachShader(p,s2);gl.linkProgram(p);return p;
      }
      const sp=mkProg(VERT,FRAG_SCENE),bp=mkProg(VERT,FRAG_BLUR);
      const FBO=248;
      const tex=gl.createTexture(),fbo=gl.createFramebuffer();
      gl.bindTexture(gl.TEXTURE_2D,tex);
      gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,FBO,FBO,0,gl.RGBA,gl.UNSIGNED_BYTE,null);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
      gl.bindFramebuffer(gl.FRAMEBUFFER,fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER,gl.COLOR_ATTACHMENT0,gl.TEXTURE_2D,tex,0);
      gl.bindFramebuffer(gl.FRAMEBUFFER,null);
      const qBuf=gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER,qBuf);
      gl.bufferData(gl.ARRAY_BUFFER,new Float32Array([-1,-1,1,-1,-1,1,-1,1,1,-1,1,1]),gl.STATIC_DRAW);
      const sPos=gl.getAttribLocation(sp,'aPos'),bPos=gl.getAttribLocation(bp,'aPos');
      const sU={};['uTime','uRot','uEnergy','uError','uDark','uBodyColor','uAccentColor','uMist','uAura','uNebula','uNeedsYou','uListen','uGuard','uSpeak','uSleep','uVoice','uBands','uTaskCount','uTaskColors'].forEach(k=>sU[k]=gl.getUniformLocation(sp,k));
      const bU={};['uTex','uTime','uRoll','uEnergy','uMist'].forEach(k=>bU[k]=gl.getUniformLocation(bp,k));

      const eyeL=document.getElementById('eyeL'),eyeR=document.getElementById('eyeR'),shL=document.getElementById('shL'),shR=document.getElementById('shR');
      const pathL=document.getElementById('pathL'),pathR=document.getElementById('pathR'),shPL=document.getElementById('shPL'),shPR=document.getElementById('shPR');
      const openG=document.getElementById('openG'),pathG=document.getElementById('pathG');

      const EYE_T=0.305,EYE_P=-0.035;
      const LB={x:Math.sin(-EYE_T)*Math.cos(EYE_P),y:Math.sin(EYE_P),z:Math.cos(-EYE_T)*Math.cos(EYE_P)};
      const RB={x:Math.sin(EYE_T)*Math.cos(EYE_P),y:Math.sin(EYE_P),z:Math.cos(EYE_T)*Math.cos(EYE_P)};

      let cfg={
        l1Count:0,
        l1Colors:['#4FD1D9','#58A0F8','#B084F8'],
        l2:'idle',
        l3:'none',
        hovered:false,
        dark:true,
        voiceLevel:0,
        silhouette:'sphere',
        bodyColor:'#07080d',
        accentColor:'#2c3244',
        eyeColor:'#ffffff',
        mist:0.58,
        aura:0
      };
      let ptr={x:0,y:0,active:false};
      let glanceTarget={x:0,y:0,until:-1};
      let wakeAt=-10000;
      let errStartAt=0;
      let idleSince=performance.now();
      let yaw=0,pitch=0,roll=0,yawV=0,pitchV=0,rollV=0,energy=0.24,simTime=Math.random()*6,lastTs=performance.now();
      let errM=0,nyM=0,lstM=0,grdM=0,spkM=0,slpM=0,nebM=0,voiM=0;
      let bandLow=0.16,bandMid=0.18,bandHigh=0.16;
      let curTaskCount=0;
      let curTaskCols=[hexRgb('#4FD1D9'),hexRgb('#58A0F8'),hexRgb('#B084F8')];
      let curB=hexRgb(cfg.bodyColor),curA=hexRgb(cfg.accentColor),curMist=cfg.mist,curAura=cfg.aura;
      let nextBlink=lastTs+2600,blinkAt=-1000,nextPose=lastTs+2800,poseUntil=0,idlePose={y:0,p:0,r:0};

      function applyEyeColors(){
        const light=luma(cfg.bodyColor)>0.55;
        const sh=light?'rgba(13,18,30,0.22)':'rgba(140,210,255,0.30)';
        eyeL.setAttribute('fill',cfg.eyeColor); eyeR.setAttribute('fill',cfg.eyeColor);
        pathL.setAttribute('stroke',cfg.eyeColor); pathR.setAttribute('stroke',cfg.eyeColor);
        shL.setAttribute('fill',sh); shR.setAttribute('fill',sh);
        shPL.setAttribute('stroke',sh); shPR.setAttribute('stroke',sh);
      }

      window.__hi0Orb={
        update(next){
          const prevL3=cfg.l3;
          const prevL2=cfg.l2;
          if(next.l2!==cfg.l2||next.l3!==cfg.l3||next.hovered!==cfg.hovered){
            idleSince=performance.now();
          }
          if(next.l3==='error'&&prevL3!=='error'){
            errStartAt=performance.now();
          }
          if(next.l2==='listening'&&prevL2==='sleep'){
            wakeAt=performance.now();
          }
          Object.assign(cfg,next);
          applyEyeColors();
        },
        gaze(dx,dy){
          const d=Math.hypot(dx,dy);
          if(d>480||d<1){ptr.x=0;ptr.y=0;ptr.active=false;return;}
          if(d<220){idleSince=performance.now();}
          const s=Math.min(1,d/110)*(1-Math.max(0,(d-200)/280));
          ptr.x=(dx/d)*s; ptr.y=(dy/d)*s; ptr.active=true;
        },
        glance(dx,dy,durationMs){
          const d=Math.hypot(dx,dy);
          if(d<1){return;}
          const s=Math.min(1,Math.max(0.45,d/240));
          glanceTarget={x:(dx/d)*s,y:(dy/d)*s,until:performance.now()+(durationMs||900)};
        },
        wakePulse(){
          wakeAt=performance.now();
          idleSince=wakeAt;
        }
      };

      function resize(){
        const dpr=Math.min(window.devicePixelRatio||1,2);
        const w=Math.max(128,Math.round((canvas.clientWidth||80)*dpr));
        if(canvas.width!==w||canvas.height!==w){canvas.width=w;canvas.height=w;}
      }
      resize(); window.addEventListener('resize',resize);

      let signalled=false;
      function frame(now){
        const dt=Math.min((now-lastTs)/1000,0.05); lastTs=now; const tSec=now/1000;
        const l3=cfg.l3||'none';
        const isNeedsYou=l3==='needs_you';
        const isError=l3==='error';
        const hasL3=isNeedsYou||isError;

        const isIdleSleep=cfg.l2==='idle'&&!cfg.hovered&&(now-idleSince)>18000;
        const l2=isIdleSleep?'sleep':(cfg.l2||'idle');
        const isListen=l2==='listening';
        const isGuard=l2==='narration_guard';
        const isSpeak=l2==='speaking';
        const isSleep=l2==='sleep';

        const glancing=now<glanceTarget.until;
        const gazeX=glancing?glanceTarget.x:(ptr.active?ptr.x:0);
        const gazeY=glancing?glanceTarget.y:(ptr.active?ptr.y:0);
        const gazeActive=glancing||(ptr.active&&!isSleep&&!isError);

        if(l2==='idle'&&!hasL3&&!glancing&&now>=nextPose){
          const d=Math.random()<0.5?-1:1;
          idlePose={y:d*(0.24+Math.random()*0.16),p:(Math.random()-0.55)*0.12,r:d*(0.08+Math.random()*0.05)};
          poseUntil=now+1500+Math.random()*1200;
          nextPose=now+4800+Math.random()*4000;
        }
        if(!hasL3&&!isSleep&&now>=nextBlink){
          blinkAt=now;
          if(isGuard){
            nextBlink=now+6200+Math.random()*700;
          }else{
            nextBlink=Math.random()<0.22?now+240:now+3500+Math.random()*3200;
          }
        }
        const be=now-blinkAt;
        const blink=(be>=0&&be<=150&&!isSleep&&!hasL3)?Math.pow(Math.sin(be/150*Math.PI),2):0;

        let wy=0,wp=0,wr=0;
        if(isNeedsYou){
          const nc=(tSec*0.72)%1;
          const hop=Math.exp(-Math.pow((nc-0.15)/0.08,2))*0.05;
          wy=gazeActive?gazeX*0.24:0;
          wp=-0.05-hop;
          wr=-10*Math.PI/180;
        }else if(isError){
          const ee=Math.max(0,(now-errStartAt)/1000);
          const eloop=ee>3.2?(ee-3.2)%3.4:ee;
          const shake=Math.sin(eloop*24)*Math.exp(-eloop*5.0)*0.44;
          wy=shake; wp=0.04; wr=shake*0.24;
        }else if(isSleep){
          wy=0.12; wp=0.08+Math.sin(tSec*0.95)*0.025; wr=18*Math.PI/180;
        }else if(isGuard){
          // Upright posture, calm attentive gaze (zero reply jitter)
          wy=gazeActive?gazeX*0.24:0;
          wp=gazeActive?gazeY*0.12:0;
          wr=0;
        }else if(isSpeak){
          const cad=Math.sin(tSec*4.8)*(0.045+(cfg.voiceLevel||0)*0.085);
          const sway=Math.sin(tSec*2.1)*0.075;
          wy=(gazeActive?gazeX*0.30:0)+sway;
          wp=-0.04+cad;
          wr=sway*0.45;
        }else if(isListen){
          wy=gazeActive?gazeX*0.34:0;
          wp=gazeActive?gazeY*0.16:-0.05;
          wr=-6*Math.PI/180;
        }else if(gazeActive){
          wy=gazeX*0.56; wp=gazeY*0.26; wr=gazeX*0.16;
        }else if(now<poseUntil){
          wy=idlePose.y; wp=idlePose.p; wr=idlePose.r;
        }else{
          wy=Math.sin(simTime*0.45)*0.09; wp=Math.cos(simTime*0.36)*0.04; wr=Math.sin(simTime*0.40)*0.05;
        }

        const k=isError?96:72, d=isError?14.0:11.8;
        yawV+=((wy-yaw)*k-yawV*d)*dt; pitchV+=((wp-pitch)*k-pitchV*d)*dt; rollV+=((wr-roll)*58-rollV*10.8)*dt;
        yaw+=yawV*dt; pitch+=pitchV*dt; roll+=rollV*dt;

        const lr=Math.min(1,dt*5.8);
        const tb=hexRgb(cfg.bodyColor),ta=hexRgb(cfg.accentColor);
        for(let i=0;i<3;i++){curB[i]+=(tb[i]-curB[i])*lr;curA[i]+=(ta[i]-curA[i])*lr;}

        const targetTaskCount=Math.max(0,Math.min(3,cfg.l1Count||0));
        curTaskCount+=(targetTaskCount-curTaskCount)*lr;
        const rawCols=cfg.l1Colors||['#4FD1D9','#58A0F8','#B084F8'];
        for(let i=0;i<3;i++){
          const rgb=hexRgb(rawCols[i]||'#4FD1D9');
          curTaskCols[i][0]+=(rgb[0]-curTaskCols[i][0])*lr;
          curTaskCols[i][1]+=(rgb[1]-curTaskCols[i][1])*lr;
          curTaskCols[i][2]+=(rgb[2]-curTaskCols[i][2])*lr;
        }

        const wakeElapsed=Math.max(0,(now-wakeAt)/1000);
        const wakeSurge=wakeElapsed<0.9?Math.exp(-wakeElapsed*3.8)*0.72:0;
        const rawV=Math.max(0,Math.min(1,cfg.voiceLevel||0));
        // Strictly zero reply pulses during narration_guard!
        const targetV=isGuard?0:((isListen||isSpeak)?Math.min(1,Math.max(isSpeak?0.36:0.22,rawV)+wakeSurge):0);
        voiM+=(targetV-voiM)*Math.min(1,dt*(targetV>voiM?18.0:7.5));

        const vAmp=isGuard?0:Math.max(0.14,voiM);
        bandLow+=(Math.min(1,vAmp*(0.68+0.32*Math.max(0,Math.sin(tSec*5.1)*0.65+Math.cos(tSec*3.3)*0.35)))-bandLow)*Math.min(1,dt*13.0);
        bandMid+=(Math.min(1,vAmp*(0.72+0.34*Math.max(0,Math.sin(tSec*7.8+0.6)*0.65+Math.cos(tSec*5.2)*0.35)))-bandMid)*Math.min(1,dt*15.0);
        bandHigh+=(Math.min(1,vAmp*(0.66+0.32*Math.max(0,Math.sin(tSec*11.4+1.4)*0.65+Math.cos(tSec*8.6)*0.35)))-bandHigh)*Math.min(1,dt*16.0);

        const baseE=isNeedsYou?0.62:isError?0.66:isSpeak?0.78:isListen?0.56:isGuard?0.34:cfg.hovered?0.64:isSleep?0.10:(targetTaskCount>0?0.48:0.24);
        const tE=(!isGuard&&voiM>0.02)?Math.max(baseE,0.52+voiM*0.40):baseE;
        energy+=(tE-energy)*lr; curMist+=(cfg.mist-curMist)*lr; curAura+=(cfg.aura-curAura)*lr;

        errM+=((isError?1:0)-errM)*lr;
        nyM+=((isNeedsYou?1:0)-nyM)*lr;
        lstM+=((isListen&&!hasL3?1:0)-lstM)*lr;
        grdM+=((isGuard&&!hasL3?1:0)-grdM)*lr;
        spkM+=((isSpeak&&!hasL3?1:0)-spkM)*lr;
        slpM+=((isSleep&&!hasL3?1:0)-slpM)*lr;
        nebM+=((cfg.silhouette==='nebula'?1:0)-nebM)*lr;
        simTime+=dt*(0.72+energy*0.66);

        gl.bindFramebuffer(gl.FRAMEBUFFER,fbo); gl.viewport(0,0,FBO,FBO); gl.clearColor(0,0,0,0); gl.clear(gl.COLOR_BUFFER_BIT);
        gl.useProgram(sp); gl.bindBuffer(gl.ARRAY_BUFFER,qBuf); gl.enableVertexAttribArray(sPos); gl.vertexAttribPointer(sPos,2,gl.FLOAT,false,0,0);
        gl.uniform1f(sU.uTime,simTime); gl.uniform3f(sU.uRot,yaw,pitch,roll); gl.uniform1f(sU.uEnergy,energy);
        gl.uniform1f(sU.uError,errM); gl.uniform1f(sU.uDark,cfg.dark?1:0);
        gl.uniform3f(sU.uBodyColor,curB[0],curB[1],curB[2]); gl.uniform3f(sU.uAccentColor,curA[0],curA[1],curA[2]);
        gl.uniform1f(sU.uMist,curMist); gl.uniform1f(sU.uAura,curAura); gl.uniform1f(sU.uNebula,nebM);
        gl.uniform1f(sU.uNeedsYou,nyM); gl.uniform1f(sU.uListen,lstM); gl.uniform1f(sU.uGuard,grdM);
        gl.uniform1f(sU.uSpeak,spkM); gl.uniform1f(sU.uSleep,slpM);
        gl.uniform1f(sU.uVoice,voiM); gl.uniform3f(sU.uBands,bandLow,bandMid,bandHigh);
        gl.uniform1f(sU.uTaskCount,curTaskCount);
        gl.uniform3fv(sU.uTaskColors,new Float32Array([
          curTaskCols[0][0],curTaskCols[0][1],curTaskCols[0][2],
          curTaskCols[1][0],curTaskCols[1][1],curTaskCols[1][2],
          curTaskCols[2][0],curTaskCols[2][1],curTaskCols[2][2]
        ]));
        gl.drawArrays(gl.TRIANGLES,0,6);

        gl.bindFramebuffer(gl.FRAMEBUFFER,null); gl.viewport(0,0,canvas.width,canvas.height); gl.clearColor(0,0,0,0); gl.clear(gl.COLOR_BUFFER_BIT);
        gl.useProgram(bp); gl.bindBuffer(gl.ARRAY_BUFFER,qBuf); gl.enableVertexAttribArray(bPos); gl.vertexAttribPointer(bPos,2,gl.FLOAT,false,0,0);
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D,tex);
        gl.uniform1i(bU.uTex,0); gl.uniform1f(bU.uTime,simTime); gl.uniform1f(bU.uRoll,roll); gl.uniform1f(bU.uEnergy,energy); gl.uniform1f(bU.uMist,curMist);
        gl.drawArrays(gl.TRIANGLES,0,6);

        const rSvg=23.2+(isNeedsYou||isListen?0.4:0), deg=roll*180/Math.PI;
        const lp=rot3(LB.x,LB.y,LB.z,yaw,pitch,roll), rp=rot3(RB.x,RB.y,RB.z,yaw,pitch,roll);
        const lx=50+lp.x*rSvg,ly=49-lp.y*rSvg, rx=50+rp.x*rSvg,ry=49-rp.y*rSvg;
        const ls=Math.max(0.46,Math.sqrt(Math.max(0,lp.z))), rs=Math.max(0.46,Math.sqrt(Math.max(0,rp.z)));
        const shDx=(-yaw*2.3+0.45)*0.72, shDy=(-pitch*1.8+1.65)*0.72;

        // L3 unified > < chevron eyes for BOTH needs_you and error; L2 sleep uses crescent eyes.
        if(hasL3||isSleep){
          openG.style.display='none'; shL.style.display='none'; shR.style.display='none';
          pathG.style.display='inline'; shPL.style.display='inline'; shPR.style.display='inline';
          const dL=hasL3?chevPath(lx,ly,4.3*ls,3.1,1):sleepPath(lx,ly,3.35*ls);
          const dR=hasL3?chevPath(rx,ry,4.3*rs,3.1,-1):sleepPath(rx,ry,3.35*rs);
          const tL=`rotate(${deg.toFixed(2)} ${lx.toFixed(2)} ${ly.toFixed(2)})`, tR=`rotate(${deg.toFixed(2)} ${rx.toFixed(2)} ${ry.toFixed(2)})`;
          const shT=`translate(${shDx.toFixed(2)} ${shDy.toFixed(2)})`;
          pathL.setAttribute('d',dL); pathL.setAttribute('transform',tL); pathR.setAttribute('d',dR); pathR.setAttribute('transform',tR);
          shPL.setAttribute('d',dL); shPL.setAttribute('transform',`${shT} ${tL}`); shPR.setAttribute('d',dR); shPR.setAttribute('transform',`${shT} ${tR}`);
        } else {
          pathG.style.display='none'; shPL.style.display='none'; shPR.style.display='none';
          openG.style.display='inline'; shL.style.display='inline'; shR.style.display='inline';
          const boost=isListen?(1.09+voiM*0.04):isSpeak?(1.06+voiM*0.11):isGuard?1.02:(cfg.hovered?1.05:1.0);
          const baseR=3.60*boost, rxM=0.85, ryM=1.22;
          const eRxL=baseR*rxM*ls, eRxR=baseR*rxM*rs, eRy=Math.max(0.38,baseR*ryM*(1-0.90*blink));
          setCap(eyeL,lx,ly,eRxL,eRy,deg); setCap(eyeR,rx,ry,eRxR,eRy,deg);
          setCap(shL,lx+shDx,ly+shDy,eRxL*1.06,eRy*1.05,deg); setCap(shR,rx+shDx,ry+shDy,eRxR*1.06,eRy*1.05,deg);
        }

        if(!signalled){
          signalled=true;
          try{window.webkit.messageHandlers.orbReady.postMessage('ok');}catch(_){}
        }
        requestAnimationFrame(frame);
      }
      applyEyeColors();
      requestAnimationFrame(frame);
    })();
    </script></body></html>
    """
}
