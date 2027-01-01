use super::*;
use std::fs;

#[test]
fn parses_corners_window_kinds_and_launch_flags() {
    for (raw, expected, text) in [
        (None, FusionCorner::BottomRight, "bottom-right"),
        (Some(""), FusionCorner::BottomRight, "bottom-right"),
        (
            Some(" BOTTOM-LEFT \n"),
            FusionCorner::BottomLeft,
            "bottom-left",
        ),
        (Some("top-left"), FusionCorner::TopLeft, "top-left"),
        (Some("TOP-RIGHT"), FusionCorner::TopRight, "top-right"),
        (Some("invalid"), FusionCorner::BottomRight, "bottom-right"),
    ] {
        assert_eq!(FusionCorner::parse(raw), expected);
        assert_eq!(expected.as_str(), text);
    }

    for (raw, expected, parks, def_size) in [
        (None, FusionWindowKind::Artifact, false, (1120.0, 760.0)),
        (
            Some("Browser"),
            FusionWindowKind::Browser,
            true,
            (1220.0, 820.0),
        ),
        (
            Some(" wayland "),
            FusionWindowKind::Wayland,
            true,
            (980.0, 660.0),
        ),
        (
            Some("computer"),
            FusionWindowKind::Computer,
            true,
            (1280.0, 800.0),
        ),
        (
            Some("panel"),
            FusionWindowKind::Panel,
            false,
            (1040.0, 700.0),
        ),
        (
            Some("settings"),
            FusionWindowKind::Settings,
            false,
            (880.0, 640.0),
        ),
        (
            Some("classic"),
            FusionWindowKind::Classic,
            false,
            (1360.0, 880.0),
        ),
        (
            Some("unknown"),
            FusionWindowKind::Artifact,
            false,
            (1120.0, 760.0),
        ),
    ] {
        assert_eq!(FusionWindowKind::parse(raw), expected);
        assert_eq!(expected.parks_on_close(), parks);
        assert_eq!(expected.default_size(), def_size);
    }

    for (env_val, expected) in [
        (None, true),
        (Some(""), true),
        (Some("0"), true),
        (Some("false"), true),
        (Some("no"), true),
        (Some("1"), false),
        (Some(" TRUE "), false),
        (Some("yes"), false),
        (Some("YES\n"), false),
    ] {
        assert_eq!(should_launch_native_fusion(env_val), expected);
    }
}

#[test]
fn orb_frame_clamping_taskbar_clearance_and_nearest_corner_windows_coords() {
    // 1920x1080 with 48px bottom taskbar -> rcWork = (0, 0, 1920, 1032)
    let bottom_tb = FusionRect::new(0.0, 0.0, 1920.0, 1032.0);
    for (corner, x, y) in [
        (FusionCorner::BottomRight, 1582.0, 814.0),
        (FusionCorner::BottomLeft, 18.0, 814.0),
        (FusionCorner::TopLeft, 18.0, 18.0),
        (FusionCorner::TopRight, 1582.0, 18.0),
    ] {
        let frame = compute_orb_panel_frame(bottom_tb, corner, 320.0, 200.0, 18.0);
        assert_eq!(frame, FusionRect::new(x, y, 320.0, 200.0));
        assert!(frame.y + frame.height <= bottom_tb.y + bottom_tb.height - 18.0);
    }

    // Top taskbar (48px) on a left-side secondary monitor (negative x origin)
    let top_tb = FusionRect::new(-1920.0, 48.0, 1920.0, 1032.0);
    assert_eq!(
        compute_orb_panel_frame(top_tb, FusionCorner::TopLeft, 200.0, 150.0, 18.0),
        FusionRect::new(-1902.0, 66.0, 200.0, 150.0)
    );
    assert_eq!(
        compute_orb_panel_frame(top_tb, FusionCorner::BottomRight, 200.0, 150.0, 18.0),
        FusionRect::new(-218.0, 912.0, 200.0, 150.0)
    );

    // Left-docked taskbar (64px) -> rcWork starts at x=64
    let left_tb = FusionRect::new(64.0, 0.0, 1856.0, 1080.0);
    assert_eq!(
        compute_orb_panel_frame(left_tb, FusionCorner::BottomLeft, 240.0, 160.0, 18.0),
        FusionRect::new(82.0, 902.0, 240.0, 160.0)
    );

    // Clamping oversized, undersized, and non-finite content dimensions
    let tiny = FusionRect::new(0.0, 0.0, 400.0, 300.0);
    assert_eq!(
        compute_orb_panel_frame(tiny, FusionCorner::BottomRight, 999.0, 999.0, 18.0),
        FusionRect::new(18.0, 18.0, 364.0, 264.0)
    );
    let under = compute_orb_panel_frame(tiny, FusionCorner::TopLeft, 20.0, f64::NAN, -5.0);
    assert_eq!(under, FusionRect::new(18.0, 18.0, 88.0, 88.0));

    assert_eq!(clamp_orb_content_size(50.0, 900.0), (128.0, 640.0));
    assert_eq!(clamp_orb_content_size(600.0, 200.2), (480.0, 201.0));
    assert_eq!(
        clamp_orb_content_size(f64::NAN, f64::INFINITY),
        (128.0, 128.0)
    );

    // Nearest corner in Windows top-left screen coordinates (y increases downward)
    let vf = FusionRect::new(100.0, 50.0, 1000.0, 800.0); // midpoint (600, 450)
    for (px, py, expected) in [
        (200.0, 100.0, FusionCorner::TopLeft),
        (900.0, 100.0, FusionCorner::TopRight),
        (200.0, 700.0, FusionCorner::BottomLeft),
        (900.0, 700.0, FusionCorner::BottomRight),
        (600.0, 450.0, FusionCorner::BottomRight),
        (f64::NAN, 10.0, FusionCorner::BottomRight),
    ] {
        assert_eq!(
            nearest_fusion_corner(FusionPoint::new(px, py), vf),
            expected
        );
    }
}

#[test]
fn formats_localized_window_titles_and_sanitizes_paths() {
    for (kind, raw, locale, expected) in [
        (
            FusionWindowKind::Browser,
            "东京机票调研",
            "zh-Hans",
            "东京机票调研 — Hi0",
        ),
        (FusionWindowKind::Browser, "2048", "en", "2048 — Hi0"),
        (FusionWindowKind::Browser, "", "zh-CN", "Hi0 浏览器"),
        (FusionWindowKind::Browser, "", "en-US", "Hi0 Browser"),
        (
            FusionWindowKind::Browser,
            "Hi0 浏览器",
            "zh-CN",
            "Hi0 浏览器",
        ),
        (
            FusionWindowKind::Artifact,
            "Q4 营收看板",
            "zh-Hans",
            "Q4 营收看板 — Hi0",
        ),
        (FusionWindowKind::Artifact, "", "en", "Hi0"),
        (FusionWindowKind::Artifact, "Hi0", "en", "Hi0"),
        (FusionWindowKind::Wayland, "foot", "zh-Hans", "foot — Hi0"),
        (FusionWindowKind::Wayland, "foot", "en", "foot — Hi0"),
        (FusionWindowKind::Wayland, "", "zh-Hans", "Hi0"),
        (FusionWindowKind::Panel, "", "en", "Hi0"),
        (FusionWindowKind::Panel, "Hi0", "zh-Hans", "Hi0"),
        (FusionWindowKind::Panel, "Works", "en", "Hi0"),
        (FusionWindowKind::Settings, "ignored", "zh-Hans", "Hi0 设置"),
        (FusionWindowKind::Settings, "ignored", "en", "Hi0 Settings"),
        (FusionWindowKind::Computer, "", "zh-Hans", "Zero 的电脑"),
        (
            FusionWindowKind::Computer,
            "ignored",
            "en",
            "Zero's Computer",
        ),
        (FusionWindowKind::Classic, "", "en", "Hi0"),
        (FusionWindowKind::Classic, "✦ Custom", "en", "Custom"),
        // Strips leading star prefix and stays idempotent when already formatted
        (
            FusionWindowKind::Browser,
            "✦ 2048 — Hi0",
            "en",
            "2048 — Hi0",
        ),
        (
            FusionWindowKind::Artifact,
            "✦ Board — Hi0",
            "en",
            "Board — Hi0",
        ),
        (
            FusionWindowKind::Wayland,
            "✦ foot — Hi0",
            "en",
            "foot — Hi0",
        ),
    ] {
        assert_eq!(format_fusion_window_title(kind, raw, locale), expected);
    }

    for valid in [
        "/",
        "/?fusion=orb&corner=bottom-right",
        "/?fusion=panel&tab=works",
        "/?fusion=settings",
        "/?fusion=browser",
        "/?fusion=wayland&surface=foot",
        "/?fusion=computer",
        "/?artifact=my%20doc&nativeWindow=1",
    ] {
        assert_eq!(sanitize_local_path(valid).as_deref(), Some(valid));
    }

    for blocked in [
        "",
        "   ",
        "index.html",
        "//evil.example/phish",
        "https://evil.example/",
        "/?next=https://evil.example",
        "/api",
        "/api/",
        "/api/v1/secrets",
        "/API/space",
        "/api?x=1",
        "/%61pi/secret",
        "/%2561pi/secret",
        "/foo/../api/secret",
        "/\\evil",
        "/bad\nheader",
        "/bad\0null",
    ] {
        assert_eq!(
            sanitize_local_path(blocked),
            None,
            "must reject {blocked:?}"
        );
    }

    assert_eq!(
        build_fusion_auth_url("127.0.0.1", 1108, "tok", "/?fusion=panel&tab=works").as_deref(),
        Some("http://127.0.0.1:1108/?fusion=panel&tab=works&sessionToken=tok")
    );
    assert_eq!(
        build_fusion_auth_url("127.0.0.1", 1108, "tok", "/#sec").as_deref(),
        Some("http://127.0.0.1:1108/?sessionToken=tok#sec")
    );
    assert_eq!(
        build_fusion_auth_url("127.0.0.1", 1108, "  ", "/?fusion=browser").as_deref(),
        Some("http://127.0.0.1:1108/?fusion=browser")
    );
    assert_eq!(
        build_fusion_auth_url("127.0.0.1", 1108, "tok", "/api/space"),
        None
    );
}

#[test]
fn parses_all_ipc_actions_generates_js_bridge_and_checks_grace_policy() {
    let cases: &[(&str, Option<FusionAction>)] = &[
        (
            r#"{"type":"hi0Fusion","action":"setOrbBounds","payload":{"width":340,"height":240,"corner":"top-left","immediate":true}}"#,
            Some(FusionAction::SetOrbBounds {
                width: 340.0,
                height: 240.0,
                corner: Some(FusionCorner::TopLeft),
                immediate: true,
            }),
        ),
        (
            r#"{"action":"setCorner","corner":"bottom-left"}"#,
            Some(FusionAction::SetCorner {
                corner: FusionCorner::BottomLeft,
            }),
        ),
        (
            r#"{"type":"hi0Fusion","action":"openWindow","payload":{"windowId":"browser","kind":"browser","title":"Docs","urlPath":"/?fusion=browser","width":1200,"height":800,"activeAiControl":true}}"#,
            Some(FusionAction::OpenWindow {
                window_id: "browser".into(),
                kind: FusionWindowKind::Browser,
                title: "Docs".into(),
                url_path: "/?fusion=browser".into(),
                width: Some(1200.0),
                height: Some(800.0),
                active_ai_control: true,
            }),
        ),
        (
            r#"{"action":"openWindow","payload":{"windowId":"x","urlPath":"/api/secret"}}"#,
            None,
        ),
        (
            r#"{"action":"openWindow","payload":{"windowId":" ","urlPath":"/?fusion=browser"}}"#,
            None,
        ),
        (
            r#"{"action":"updateWindowState","payload":{"windowId":"b","title":"T","activeAiControl":false}}"#,
            Some(FusionAction::UpdateWindowState {
                window_id: "b".into(),
                title: Some("T".into()),
                active_ai_control: Some(false),
            }),
        ),
        (
            r#"{"action":"closeOrHideWindow","windowId":"b"}"#,
            Some(FusionAction::CloseOrHideWindow {
                window_id: "b".into(),
            }),
        ),
        (
            r#"{"action":"togglePanel","tab":"chat"}"#,
            Some(FusionAction::TogglePanel {
                tab: Some("chat".into()),
            }),
        ),
        (
            r#"{"action":"togglePanel","tab":"   "}"#,
            Some(FusionAction::TogglePanel { tab: None }),
        ),
        (r#"{"action":"hidePanel"}"#, Some(FusionAction::HidePanel)),
        (
            r#"{"action":"openSettingsWindow"}"#,
            Some(FusionAction::OpenSettingsWindow),
        ),
        (
            r#"{"action":"hideOrbToStandby"}"#,
            Some(FusionAction::HideOrbToStandby),
        ),
        (
            r#"{"action":"showOrbContextMenu","payload":{"voiceActive":true,"liveViewportOpen":true,"corner":"top-right","activeTaskCount":2}}"#,
            Some(FusionAction::ShowOrbContextMenu {
                voice_active: true,
                live_viewport_open: true,
                corner: Some(FusionCorner::TopRight),
                active_task_count: 2,
            }),
        ),
        (
            r#"{"action":"openClassicDesktop"}"#,
            Some(FusionAction::OpenClassicDesktop),
        ),
        (
            r#"{"action":"focusOrbComposer"}"#,
            Some(FusionAction::FocusOrbComposer),
        ),
        (
            r#"{"action":"blurOrbComposer"}"#,
            Some(FusionAction::BlurOrbComposer),
        ),
        // Non-fusion IPC envelopes & invalid dimensions rejected
        (r#"{"type":"drag"}"#, None),
        (r#"{"type":"other","action":"hidePanel"}"#, None),
        (
            r#"{"action":"setOrbBounds","payload":{"width":0,"height":10}}"#,
            None,
        ),
        (r#"{"action":"unknownAction"}"#, None),
    ];
    for (raw, expected) in cases {
        assert_eq!(&parse_fusion_ipc_message(raw), expected, "payload={raw}");
    }

    assert_eq!(
        fusion_js_bridge_literal(false, FusionCorner::BottomRight),
        "undefined"
    );
    let js = fusion_js_bridge_literal(true, FusionCorner::TopLeft);
    for token in [
        "enabled:true",
        "corner:'top-left'",
        "setOrbBounds:",
        "setCorner:",
        "openWindow:",
        "updateWindowState:",
        "closeOrHideWindow:",
        "togglePanel:",
        "hidePanel:",
        "openSettingsWindow:",
        "hideOrbToStandby:",
        "showOrbContextMenu:",
        "openClassicDesktop:",
        "focusOrbComposer:",
        "blurOrbComposer:",
        "type:'hi0Fusion'",
    ] {
        assert!(js.contains(token), "missing bridge token {token}");
    }

    let combined = build_bridge_init_script("/*base*/", true, FusionCorner::BottomLeft);
    assert!(combined.starts_with("/*base*/"));
    assert!(combined.contains("window.hi0Native.fusion="));
    assert!(combined.contains("corner:'bottom-left'"));

    let cmd = build_fusion_command_script("set-corner", Some(("corner", "top-right")));
    assert!(cmd.contains("hi0-fusion-command"));
    assert!(cmd.contains(r#""command":"set-corner""#));
    assert!(cmd.contains(r#""corner":"top-right""#));

    assert_eq!(FUSION_PANEL_HIDDEN_UNLOAD_DELAY_SECS, 60);
    assert!(!should_unload_panel(true, 120));
    assert!(!should_unload_panel(false, 59));
    assert!(should_unload_panel(false, 60));
    assert!(should_unload_panel(false, 180));

    let tmp = std::env::temp_dir().join(format!("hi0-fusion-corner-{}", std::process::id()));
    let _ = fs::remove_file(&tmp);
    assert_eq!(
        load_persisted_fusion_corner_from(&tmp),
        FusionCorner::BottomRight
    );
    save_fusion_corner_to(&tmp, FusionCorner::TopLeft).expect("save corner");
    assert_eq!(
        load_persisted_fusion_corner_from(&tmp),
        FusionCorner::TopLeft
    );
    let _ = fs::remove_file(&tmp);
}

#[test]
fn builds_clean_consumer_orb_menu_labels_without_jargon() {
    let zh_idle = win32::build_orb_menu_labels(false, 0, "zh-Hans");
    assert_eq!(zh_idle.voice, "开始语音对话  Ctrl+Alt+Space");
    assert_eq!(zh_idle.composer, "写一句话…");
    assert_eq!(zh_idle.open_hi0, "打开 Hi0  Ctrl+Alt+K");
    assert_eq!(zh_idle.move_corner, "停靠角落");
    assert_eq!(
        zh_idle.corners,
        [
            (FusionCorner::BottomRight, "右下角"),
            (FusionCorner::BottomLeft, "左下角"),
            (FusionCorner::TopLeft, "左上角"),
            (FusionCorner::TopRight, "右上角"),
        ]
    );
    assert_eq!(zh_idle.hide_orb, "隐藏悬浮球");
    assert_eq!(zh_idle.settings, "设置…");

    let zh_busy = win32::build_orb_menu_labels(true, 3, "zh-CN");
    assert_eq!(zh_busy.voice, "结束语音对话  Ctrl+Alt+Space");
    assert_eq!(zh_busy.open_hi0, "打开 Hi0（3 项进行中）  Ctrl+Alt+K");

    let en_idle = win32::build_orb_menu_labels(false, 0, "en-US");
    assert_eq!(en_idle.voice, "Start Voice  Ctrl+Alt+Space");
    assert_eq!(en_idle.composer, "Type a Message…");
    assert_eq!(en_idle.open_hi0, "Open Hi0  Ctrl+Alt+K");
    assert_eq!(en_idle.move_corner, "Move to Corner");
    assert_eq!(
        en_idle.corners,
        [
            (FusionCorner::BottomRight, "Bottom Right"),
            (FusionCorner::BottomLeft, "Bottom Left"),
            (FusionCorner::TopLeft, "Top Left"),
            (FusionCorner::TopRight, "Top Right"),
        ]
    );
    assert_eq!(en_idle.hide_orb, "Hide Orb");
    assert_eq!(en_idle.settings, "Settings…");

    let en_busy = win32::build_orb_menu_labels(true, 2, "en");
    assert_eq!(en_busy.voice, "End Voice  Ctrl+Alt+Space");
    assert_eq!(en_busy.open_hi0, "Open Hi0 (2 running)  Ctrl+Alt+K");
}
