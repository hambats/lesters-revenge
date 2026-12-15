// Native Windows WPF Setup & Launcher GUI for Los Santos GTA V FPV Drone Simulator (WebGPU Edition).
// Styled after Lester's Revenge (AAA frameless Sunset-Obsidian deck) & compiled as C# 5.0 with .NET Framework 4.x csc.exe.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Markup;
using System.Windows.Media;
using System.Windows.Media.Effects;
using System.Windows.Media.Imaging;
using System.Windows.Threading;
using WinForms = System.Windows.Forms;

namespace GTA5FpvSetup
{
    public class AppConfig
    {
        public string GameDir { get; set; }
        public string FfmpegPath { get; set; }
        public int FlightMode { get; set; }        // 0=Standard, 1=Liftoff, 2=Bomb War
        public int DisplayOutput { get; set; }     // 0=G3 3D Stereo, 1=G3 2D 1080p, 2=PC Only
        public int QualityIdx { get; set; }        // 0=ultrafps, 1=fast, 2=balanced, 3=fidelity, 4=ultra
        public int MapIdx { get; set; }            // 0=gta5, 1=gtavi
        public int MonitorIdx { get; set; }
        public int PreferredHttpPort { get; set; }
        public int PreferredWsPort { get; set; }

        public AppConfig()
        {
            GameDir = "";
            FfmpegPath = "";
            FlightMode = 2; // Bomb War (Liftoff Physics) by default
            DisplayOutput = 0;
            QualityIdx = 1;
            MapIdx = 0;
            MonitorIdx = 0;
            PreferredHttpPort = 8755;
            PreferredWsPort = 8756;
        }
    }

    public class ProbeResult
    {
        public string GameMirrorRoot { get; set; }
        public bool HasSourceWasm { get; set; }
        public bool HasPatchedWasm { get; set; }
        public string GogglesSerial { get; set; }
        public bool GogglesRooted { get; set; }
        public bool GogglesSelinuxPermissive { get; set; }
        public string GogglesDetail { get; set; }
        public string FfmpegPath { get; set; }
        public string RecommendedEncoder { get; set; }
        public string BrowserPath { get; set; }
    }

    public static class PathHelper
    {
        public const string APP_VERSION = "0.1.0";

        public static string GetExePath()
        {
            return Assembly.GetExecutingAssembly().Location;
        }

        public static string GetInstallRoot()
        {
            string exeDir = Path.GetDirectoryName(GetExePath());
            string[] candidates = new string[]
            {
                exeDir,
                Path.GetFullPath(Path.Combine(exeDir, "..")),
                Directory.GetCurrentDirectory()
            };
            foreach (string c in candidates)
            {
                if (string.IsNullOrEmpty(c)) continue;
                if (File.Exists(Path.Combine(c, "web", "fpv_index.html")) ||
                    File.Exists(Path.Combine(c, "bin", "serve_fpv_rs.exe")))
                {
                    return c;
                }
            }
            return exeDir;
        }

        public static string GetWritableDataDir(string installRoot)
        {
            string rootPatched = Path.Combine(installRoot, "patched", "game.wasm");
            string rootData = Path.Combine(installRoot, "data");
            if (IsDirectoryWritable(installRoot))
            {
                if (File.Exists(rootPatched) && !Directory.Exists(rootData))
                {
                    return installRoot;
                }
                return rootData;
            }
            string localApp = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            return Path.Combine(localApp, "GTA5FpvSim");
        }

        private static bool IsDirectoryWritable(string dir)
        {
            try
            {
                Directory.CreateDirectory(dir);
                string probe = Path.Combine(dir, ".write_test_" + Process.GetCurrentProcess().Id + ".tmp");
                File.WriteAllText(probe, "ok");
                File.Delete(probe);
                return true;
            }
            catch
            {
                return false;
            }
        }

        public static string FindNewestFile(params string[] paths)
        {
            string best = null;
            DateTime bestTime = DateTime.MinValue;
            foreach (string p in paths)
            {
                if (string.IsNullOrEmpty(p) || !File.Exists(p)) continue;
                DateTime wt = File.GetLastWriteTimeUtc(p);
                if (best == null || wt > bestTime)
                {
                    best = p;
                    bestTime = wt;
                }
            }
            return best;
        }

        public static string FindServeExe(string root)
        {
            string exeDir = Path.GetDirectoryName(GetExePath());
            return FindNewestFile(
                Path.Combine(root, "bin", "serve_fpv_rs.exe"),
                Path.Combine(root, "rust_port", "target_bin", "release", "serve_fpv_rs.exe"),
                Path.Combine(root, "rust_port", "bin", "serve_fpv_rs.exe"),
                Path.Combine(root, "rust_port", "target", "release", "serve_fpv_rs.exe"),
                Path.Combine(exeDir, "serve_fpv_rs.exe")
            );
        }

        public static string FindBridgeExe(string root)
        {
            string exeDir = Path.GetDirectoryName(GetExePath());
            return FindNewestFile(
                Path.Combine(root, "bin", "g3_bridge_rs.exe"),
                Path.Combine(root, "rust_port", "target_bin", "release", "g3_bridge_rs.exe"),
                Path.Combine(root, "rust_port", "bin", "g3_bridge_rs.exe"),
                Path.Combine(root, "rust_port", "target", "release", "g3_bridge_rs.exe"),
                Path.Combine(exeDir, "g3_bridge_rs.exe")
            );
        }

        public static string FindAdbExe(string root)
        {
            string exeDir = Path.GetDirectoryName(GetExePath());
            string[] cands = new string[]
            {
                Path.Combine(root, "tools", "adb.exe"),
                Path.Combine(exeDir, "tools", "adb.exe"),
                Path.Combine(root, "platform-tools", "adb.exe"),
                Path.GetFullPath(Path.Combine(root, "..", "platform-tools", "adb.exe"))
            };
            foreach (string c in cands)
            {
                if (File.Exists(c)) return c;
            }
            return FindInPath("adb.exe");
        }

        public static string FindGogglesOutDir(string root)
        {
            string[] cands = new string[]
            {
                Path.Combine(root, "goggles", "out"),
                Path.Combine(root, "goggles")
            };
            foreach (string c in cands)
            {
                if (File.Exists(Path.Combine(c, "g3_fpv_rx"))) return c;
            }
            return null;
        }

        public static string FindBrowserExe()
        {
            string[] cands = new string[]
            {
                @"C:\Program Files\Google\Chrome\Application\chrome.exe",
                @"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"Google\Chrome\Application\chrome.exe"),
                @"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
                @"C:\Program Files\Microsoft\Edge\Application\msedge.exe"
            };
            foreach (string c in cands)
            {
                if (File.Exists(c)) return c;
            }
            return null;
        }

        public static string FindInPath(string exe)
        {
            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
            foreach (string part in pathEnv.Split(';'))
            {
                string dir = part.Trim();
                if (dir.Length == 0) continue;
                try
                {
                    string full = Path.Combine(dir, exe);
                    if (File.Exists(full)) return full;
                }
                catch { }
            }
            return null;
        }

        public static string ResolveMirrorRoot(string userPath)
        {
            if (string.IsNullOrEmpty(userPath) || !Directory.Exists(userPath)) return null;
            string[] cands = new string[]
            {
                userPath,
                Path.Combine(userPath, "playgta5.com"),
                Path.Combine(userPath, "mirror", "playgta5.com"),
                Path.Combine(userPath, "playgta5-offline", "mirror", "playgta5.com"),
                Path.Combine(userPath, "playgta5", "playgta5-offline", "mirror", "playgta5.com")
            };
            foreach (string c in cands)
            {
                if (File.Exists(Path.Combine(c, "b", "8b0b5899ed", "game.wasm")) ||
                    File.Exists(Path.Combine(c, "b", "8b0b5899ed", "wgpu_worker.js")))
                {
                    return c;
                }
            }
            return null;
        }

        public static BitmapImage LoadHeroBitmap(string installRoot)
        {
            try
            {
                Assembly asm = Assembly.GetExecutingAssembly();
                using (Stream st = asm.GetManifestResourceStream("lester_hero.jpg"))
                {
                    if (st != null)
                    {
                        BitmapImage bi = new BitmapImage();
                        bi.BeginInit();
                        bi.CacheOption = BitmapCacheOption.OnLoad;
                        bi.StreamSource = st;
                        bi.EndInit();
                        bi.Freeze();
                        return bi;
                    }
                }
            }
            catch { }

            string exeDir = Path.GetDirectoryName(GetExePath());
            string[] diskCands = new string[]
            {
                Path.Combine(exeDir, "launcher", "lester_hero.jpg"),
                Path.Combine(installRoot, "launcher", "lester_hero.jpg"),
                Path.Combine(exeDir, "lester_hero.jpg")
            };
            foreach (string disk in diskCands)
            {
                if (File.Exists(disk))
                {
                    try
                    {
                        BitmapImage bi = new BitmapImage();
                        bi.BeginInit();
                        bi.CacheOption = BitmapCacheOption.OnLoad;
                        bi.UriSource = new Uri(disk, UriKind.Absolute);
                        bi.EndInit();
                        bi.Freeze();
                        return bi;
                    }
                    catch { }
                }
            }
            return null;
        }

        public static string FormatWinArgs(IList<string> args)
        {
            List<string> quoted = new List<string>();
            foreach (string a in args)
            {
                if (a.Length == 0)
                {
                    quoted.Add("\"\"");
                }
                else if (a.IndexOfAny(new char[] { ' ', '\t', '"' }) < 0)
                {
                    quoted.Add(a);
                }
                else
                {
                    StringBuilder sb = new StringBuilder("\"");
                    int bs = 0;
                    for (int i = 0; i < a.Length; i++)
                    {
                        char ch = a[i];
                        if (ch == '\\')
                        {
                            bs++;
                        }
                        else if (ch == '"')
                        {
                            sb.Append('\\', bs * 2 + 1);
                            sb.Append('"');
                            bs = 0;
                        }
                        else
                        {
                            sb.Append('\\', bs);
                            sb.Append(ch);
                            bs = 0;
                        }
                    }
                    sb.Append('\\', bs * 2);
                    sb.Append('"');
                    quoted.Add(sb.ToString());
                }
            }
            return string.Join(" ", quoted.ToArray());
        }

        public static string RunProcessCapture(string exe, string[] args, int timeoutMs, out int exitCode, out string stdErr)
        {
            exitCode = -1;
            stdErr = "";
            if (string.IsNullOrEmpty(exe) || !File.Exists(exe)) return "";
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo();
                psi.FileName = exe;
                psi.Arguments = FormatWinArgs(args);
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.RedirectStandardOutput = true;
                psi.RedirectStandardError = true;

                using (Process p = Process.Start(psi))
                {
                    Task<string> outT = p.StandardOutput.ReadToEndAsync();
                    Task<string> errT = p.StandardError.ReadToEndAsync();
                    if (!p.WaitForExit(timeoutMs))
                    {
                        try { p.Kill(); } catch { }
                        return "";
                    }
                    exitCode = p.ExitCode;
                    stdErr = errT.Result ?? "";
                    return outT.Result ?? "";
                }
            }
            catch (Exception ex)
            {
                stdErr = ex.Message;
                return "";
            }
        }

        public static int PickFreePort(int preferred)
        {
            for (int p = preferred; p < preferred + 25; p++)
            {
                try
                {
                    TcpListener l = new TcpListener(IPAddress.Loopback, p);
                    l.Start();
                    int bound = ((IPEndPoint)l.LocalEndpoint).Port;
                    l.Stop();
                    return bound;
                }
                catch { }
            }
            TcpListener any = new TcpListener(IPAddress.Loopback, 0);
            any.Start();
            int free = ((IPEndPoint)any.LocalEndpoint).Port;
            any.Stop();
            return free;
        }
    }

    public class MainLauncherController
    {
        private Window _win;
        private ResourceDictionary _styles;
        private Dispatcher _uiDisp;

        private readonly string _installRoot;
        private readonly string _dataDir;
        private readonly string _configPath;
        private readonly string _serveExe;
        private readonly string _bridgeExe;
        private readonly string _adbExe;
        private readonly string _gogglesOutDir;
        private AppConfig _cfg;
        private ProbeResult _probe;

        private readonly int _overrideFlight;
        private readonly int _overrideDisplay;
        private readonly int _overrideHttpPort;
        private readonly int _overrideWsPort;

        // Navigation Tabs
        private Button[] _tabBtns = new Button[3];
        private UIElement[] _tabPages = new UIElement[3];

        // Left Hero Widgets
        private TextBlock[] _heroStars = new TextBlock[5];
        private TextBlock _heroModeHint;
        private System.Windows.Shapes.Ellipse _dotGame, _dotWasm, _dotGoggles, _dotEncoder;

        // Tab 0 (Play & Setup)
        private TextBlock _badgeGame, _txtGamePath;
        private Button _btnPatchWasm;
        private Dictionary<int, Border> _modeCards = new Dictionary<int, Border>();
        private Button[] _displayPills = new Button[3];

        // Tab 1 (Flight & Display)
        private Button[] _qualityPills = new Button[5];
        private Button[] _mapPills = new Button[2];
        private List<Button> _monitorPills = new List<Button>();
        private TextBlock _hwGogglesBadge, _hwGogglesDetail;
        private TextBlock _hwEncoderBadge, _hwEncoderDetail;
        private Button _btnInstallFfmpeg;
        private TextBlock _hwBrowserBadge, _hwBrowserDetail;

        // Tab 2 (Session Log)
        private TextBox _logBox;

        // Footer Controls
        private Button _btnLaunch;
        private Button _btnRescan;
        private TextBlock _txtStatus;

        // Session Lifecycle
        private bool _updatingUi;
        private bool _isRunning;
        private bool _isProbing;
        private volatile bool _stopRequested;
        private Process _serveProc;
        private Process _bridgeProc;
        private Process _browserProc;
        private string _activeGogglesSerial;
        private string _activeProfileDir;

        public MainLauncherController(int overrideFlight, int overrideDisplay, int overrideHttpPort, int overrideWsPort)
        {
            _overrideFlight = overrideFlight;
            _overrideDisplay = overrideDisplay;
            _overrideHttpPort = overrideHttpPort;
            _overrideWsPort = overrideWsPort;

            _installRoot = PathHelper.GetInstallRoot();
            _dataDir = PathHelper.GetWritableDataDir(_installRoot);
            _configPath = Path.Combine(_dataDir, "config.json");
            _serveExe = PathHelper.FindServeExe(_installRoot);
            _bridgeExe = PathHelper.FindBridgeExe(_installRoot);
            _adbExe = PathHelper.FindAdbExe(_installRoot);
            _gogglesOutDir = PathHelper.FindGogglesOutDir(_installRoot);

            _cfg = LoadConfig();
            if (_overrideFlight >= 0) _cfg.FlightMode = _overrideFlight;
            if (_overrideDisplay >= 0) _cfg.DisplayOutput = _overrideDisplay;
            if (_overrideHttpPort > 0) _cfg.PreferredHttpPort = _overrideHttpPort;
            if (_overrideWsPort > 0) _cfg.PreferredWsPort = _overrideWsPort;
        }

        public FrameworkElement BuildRootVisual(Window ownerWindow, bool autoLaunch)
        {
            _win = ownerWindow;
            _uiDisp = (ownerWindow != null) ? ownerWindow.Dispatcher : Dispatcher.CurrentDispatcher;
            EnsureStyles();

            Border outer = new Border();
            outer.Width = 1160;
            outer.Height = 700;
            outer.CornerRadius = new CornerRadius(14);
            outer.BorderThickness = new Thickness(1);
            outer.BorderBrush = BrushFromHex("#77F5A623");
            outer.Background = BrushFromHex("#0A0C10");
            outer.ClipToBounds = true;

            Grid rootGrid = new Grid();
            outer.Child = rootGrid;

            // Layer 1: Full-Bleed Lester Hero Artwork
            BitmapImage heroImg = PathHelper.LoadHeroBitmap(_installRoot);
            if (heroImg != null)
            {
                System.Windows.Controls.Image bgImg = new System.Windows.Controls.Image();
                bgImg.Source = heroImg;
                bgImg.Width = 1244;
                bgImg.Height = 700;
                bgImg.Stretch = Stretch.Fill;
                bgImg.HorizontalAlignment = HorizontalAlignment.Left;
                bgImg.VerticalAlignment = VerticalAlignment.Top;
                bgImg.Margin = new Thickness(-120, 0, 0, 0);
                RenderOptions.SetBitmapScalingMode(bgImg, BitmapScalingMode.HighQuality);
                rootGrid.Children.Add(bgImg);
            }

            // Smooth horizontal Sunset-Obsidian fade into right command deck
            Border horizFade = new Border();
            LinearGradientBrush hBrush = new LinearGradientBrush();
            hBrush.StartPoint = new System.Windows.Point(0, 0.5);
            hBrush.EndPoint = new System.Windows.Point(1, 0.5);
            hBrush.GradientStops.Add(new GradientStop(ColorFromHex("#00090B0F"), 0.00));
            hBrush.GradientStops.Add(new GradientStop(ColorFromHex("#18090B0F"), 0.30));
            hBrush.GradientStops.Add(new GradientStop(ColorFromHex("#EE090B0F"), 0.43));
            hBrush.GradientStops.Add(new GradientStop(ColorFromHex("#FA090B0F"), 1.00));
            horizFade.Background = hBrush;
            rootGrid.Children.Add(horizFade);

            // Top & bottom subtle hero readability scrims
            Grid heroScrims = new Grid();
            heroScrims.HorizontalAlignment = HorizontalAlignment.Left;
            heroScrims.Width = 500;
            Border topScrim = new Border();
            topScrim.Height = 250;
            topScrim.VerticalAlignment = VerticalAlignment.Top;
            topScrim.Background = new LinearGradientBrush(ColorFromHex("#D806080B"), ColorFromHex("#0006080B"), 90.0);
            heroScrims.Children.Add(topScrim);

            Border botScrim = new Border();
            botScrim.Height = 140;
            botScrim.VerticalAlignment = VerticalAlignment.Bottom;
            botScrim.Background = new LinearGradientBrush(ColorFromHex("#0006080B"), ColorFromHex("#EE06080B"), 90.0);
            heroScrims.Children.Add(botScrim);
            rootGrid.Children.Add(heroScrims);

            // Main 2-column split (Left 475px Hero Showcase | Right 685px Frosted Command Deck)
            Grid cols = new Grid();
            ColumnDefinition c0 = new ColumnDefinition(); c0.Width = new GridLength(475);
            ColumnDefinition c1 = new ColumnDefinition(); c1.Width = new GridLength(1, GridUnitType.Star);
            cols.ColumnDefinitions.Add(c0);
            cols.ColumnDefinitions.Add(c1);
            rootGrid.Children.Add(cols);

            UIElement leftHero = BuildLeftHeroPanel();
            Grid.SetColumn(leftHero, 0);
            cols.Children.Add(leftHero);

            UIElement rightDeck = BuildRightCommandDeck();
            Grid.SetColumn(rightDeck, 1);
            cols.Children.Add(rightDeck);

            SyncUiFromConfig();
            SelectTab(0);

            if (ownerWindow != null)
            {
                ownerWindow.Loaded += delegate
                {
                    AppendLog("Install root: " + _installRoot);
                    AppendLog("Data dir:     " + _dataDir);
                    RefreshProbeAsync(autoLaunch);
                };
                ownerWindow.Closing += delegate
                {
                    _stopRequested = true;
                    StopAllProcesses();
                };
            }
            else
            {
                // Preview / Headless layout defaults
                SetLed(_dotGame, 2);
                SetLed(_dotWasm, 2);
                SetLed(_dotGoggles, 2);
                SetLed(_dotEncoder, 1);
                if (_txtGamePath != null)
                {
                    _txtGamePath.Text = string.IsNullOrEmpty(_cfg.GameDir)
                        ? "Point to your playgta5-offline folder..."
                        : _cfg.GameDir;
                }
            }

            return outer;
        }

        private UIElement BuildLeftHeroPanel()
        {
            Grid hero = new Grid();
            hero.Margin = new Thickness(26, 22, 20, 20);
            hero.MouseLeftButtonDown += (s, e) =>
            {
                if (_win != null && e.ButtonState == MouseButtonState.Pressed)
                {
                    try { _win.DragMove(); } catch { }
                }
            };

            StackPanel topLockup = new StackPanel();
            topLockup.VerticalAlignment = VerticalAlignment.Top;

            Border tagPill = new Border();
            tagPill.HorizontalAlignment = HorizontalAlignment.Left;
            tagPill.CornerRadius = new CornerRadius(12);
            tagPill.Background = BrushFromHex("#CC14171F");
            tagPill.BorderBrush = BrushFromHex("#88F5A623");
            tagPill.BorderThickness = new Thickness(1);
            tagPill.Padding = new Thickness(10, 4, 10, 4);
            tagPill.Margin = new Thickness(0, 0, 0, 8);
            TextBlock tagTxt = new TextBlock();
            tagTxt.Text = "LOS SANTOS FPV SANDBOX  \u2022  WEBGPU + GOGGLES 3";
            tagTxt.FontFamily = new System.Windows.Media.FontFamily("Segoe UI Semibold");
            tagTxt.FontSize = 10;
            tagTxt.Foreground = BrushFromHex("#FFD54F");
            tagPill.Child = tagTxt;
            topLockup.Children.Add(tagPill);

            DropShadowEffect titleShadow = new DropShadowEffect();
            titleShadow.Color = Colors.Black;
            titleShadow.BlurRadius = 10;
            titleShadow.ShadowDepth = 3;
            titleShadow.Opacity = 0.95;

            TextBlock title1 = new TextBlock();
            title1.Text = "LESTER'S";
            title1.FontFamily = new System.Windows.Media.FontFamily("Impact, Arial Black");
            title1.FontSize = 52;
            title1.Foreground = System.Windows.Media.Brushes.White;
            title1.Margin = new Thickness(0, -4, 0, -14);
            title1.Effect = titleShadow;
            topLockup.Children.Add(title1);

            TextBlock title2 = new TextBlock();
            title2.Text = "REVENGE";
            title2.FontFamily = new System.Windows.Media.FontFamily("Impact, Arial Black");
            title2.FontSize = 62;
            LinearGradientBrush goldGrad = new LinearGradientBrush();
            goldGrad.StartPoint = new System.Windows.Point(0, 0);
            goldGrad.EndPoint = new System.Windows.Point(0, 1);
            goldGrad.GradientStops.Add(new GradientStop(ColorFromHex("#FFF59D"), 0.0));
            goldGrad.GradientStops.Add(new GradientStop(ColorFromHex("#F5A623"), 0.52));
            goldGrad.GradientStops.Add(new GradientStop(ColorFromHex("#E65100"), 1.0));
            title2.Foreground = goldGrad;
            title2.Margin = new Thickness(0, 0, 0, 6);
            title2.Effect = titleShadow;
            topLockup.Children.Add(title2);

            Border starBar = new Border();
            starBar.HorizontalAlignment = HorizontalAlignment.Left;
            starBar.CornerRadius = new CornerRadius(8);
            starBar.Background = BrushFromHex("#BB0A0C10");
            starBar.BorderBrush = BrushFromHex("#44FFFFFF");
            starBar.BorderThickness = new Thickness(1);
            starBar.Padding = new Thickness(10, 5, 12, 5);
            StackPanel starRow = new StackPanel();
            starRow.Orientation = Orientation.Horizontal;
            for (int i = 0; i < 5; ++i)
            {
                TextBlock st = new TextBlock();
                st.Text = "\u2605";
                st.FontSize = 18;
                st.Margin = new Thickness(0, -2, 4, -2);
                st.Foreground = BrushFromHex("#FFD54F");
                _heroStars[i] = st;
                starRow.Children.Add(st);
            }
            _heroModeHint = new TextBlock();
            _heroModeHint.Text = "BOMB WAR & 5-WAVE INVASION";
            _heroModeHint.FontFamily = new System.Windows.Media.FontFamily("Segoe UI Bold");
            _heroModeHint.FontSize = 10.5;
            _heroModeHint.Foreground = BrushFromHex("#D8E2EE");
            _heroModeHint.VerticalAlignment = VerticalAlignment.Center;
            _heroModeHint.Margin = new Thickness(6, 0, 0, 0);
            starRow.Children.Add(_heroModeHint);
            starBar.Child = starRow;
            topLockup.Children.Add(starBar);

            hero.Children.Add(topLockup);

            // Bottom LED Status Strip
            StackPanel botDock = new StackPanel();
            botDock.VerticalAlignment = VerticalAlignment.Bottom;

            WrapPanel statusRow = new WrapPanel();
            statusRow.Margin = new Thickness(0, 0, 0, 8);
            statusRow.Children.Add(MakeStatusLedPill("GAME DATA", out _dotGame));
            statusRow.Children.Add(MakeStatusLedPill("WASM PATCH", out _dotWasm));
            statusRow.Children.Add(MakeStatusLedPill("GOGGLES 3", out _dotGoggles));
            statusRow.Children.Add(MakeStatusLedPill("GPU ENCODER", out _dotEncoder));
            botDock.Children.Add(statusRow);

            TextBlock footTxt = new TextBlock();
            footTxt.Text = "v" + PathHelper.APP_VERSION + "  \u2022  LIFTOFF PHYSICS  \u2022  GOGGLES 3 STEREO";
            footTxt.FontFamily = new System.Windows.Media.FontFamily("Segoe UI Semibold");
            footTxt.FontSize = 10;
            footTxt.Foreground = BrushFromHex("#9AA5B4");
            botDock.Children.Add(footTxt);

            hero.Children.Add(botDock);
            return hero;
        }

        private UIElement BuildRightCommandDeck()
        {
            Border deck = new Border();
            deck.BorderThickness = new Thickness(1, 0, 0, 0);
            deck.BorderBrush = BrushFromHex("#33F5A623");
            deck.Background = BrushFromHex("#CC0B0D12");

            Grid layout = new Grid();
            RowDefinition rTop = new RowDefinition(); rTop.Height = new GridLength(58);
            RowDefinition rBody = new RowDefinition(); rBody.Height = new GridLength(1, GridUnitType.Star);
            RowDefinition rFoot = new RowDefinition(); rFoot.Height = new GridLength(90);
            layout.RowDefinitions.Add(rTop);
            layout.RowDefinitions.Add(rBody);
            layout.RowDefinitions.Add(rFoot);
            deck.Child = layout;

            // Top Chrome Bar (Tabs + Minimize/Close)
            Grid topBar = new Grid();
            topBar.Margin = new Thickness(20, 12, 16, 8);
            topBar.Background = System.Windows.Media.Brushes.Transparent;
            topBar.MouseLeftButtonDown += (s, e) =>
            {
                if (_win != null && e.ButtonState == MouseButtonState.Pressed)
                {
                    try { _win.DragMove(); } catch { }
                }
            };

            Border tabStripBg = new Border();
            tabStripBg.HorizontalAlignment = HorizontalAlignment.Left;
            tabStripBg.CornerRadius = new CornerRadius(9);
            tabStripBg.Background = BrushFromHex("#18FFFFFF");
            tabStripBg.BorderBrush = BrushFromHex("#28FFFFFF");
            tabStripBg.BorderThickness = new Thickness(1);
            tabStripBg.Padding = new Thickness(3);

            StackPanel tabRow = new StackPanel();
            tabRow.Orientation = Orientation.Horizontal;
            string[] tabTitles = new string[] { "PLAY & SETUP", "FLIGHT & DISPLAY", "SESSION LOG" };
            for (int i = 0; i < 3; ++i)
            {
                int cap = i;
                Button b = new Button();
                b.Content = tabTitles[i];
                b.Style = (Style)_styles["TabButtonStyle"];
                b.Padding = new Thickness(14, 6, 14, 6);
                b.Margin = new Thickness(2, 0, 2, 0);
                b.Click += (s, e) => { SelectTab(cap); };
                _tabBtns[i] = b;
                tabRow.Children.Add(b);
            }
            tabStripBg.Child = tabRow;
            topBar.Children.Add(tabStripBg);

            StackPanel winBtns = new StackPanel();
            winBtns.Orientation = Orientation.Horizontal;
            winBtns.HorizontalAlignment = HorizontalAlignment.Right;
            Button btnMin = new Button();
            btnMin.Content = "\u2014";
            btnMin.Width = 32;
            btnMin.Height = 30;
            btnMin.Style = (Style)_styles["ChromeWinButtonStyle"];
            btnMin.Click += (s, e) => { if (_win != null) _win.WindowState = WindowState.Minimized; };
            Button btnClose = new Button();
            btnClose.Content = "\u2715";
            btnClose.Width = 32;
            btnClose.Height = 30;
            btnClose.Margin = new Thickness(6, 0, 0, 0);
            btnClose.Style = (Style)_styles["ChromeCloseButtonStyle"];
            btnClose.Click += (s, e) => { if (_win != null) _win.Close(); };
            winBtns.Children.Add(btnMin);
            winBtns.Children.Add(btnClose);
            topBar.Children.Add(winBtns);

            Grid.SetRow(topBar, 0);
            layout.Children.Add(topBar);

            // Body Pages
            Grid bodyHost = new Grid();
            bodyHost.Margin = new Thickness(20, 4, 20, 6);
            _tabPages[0] = BuildTabPlayAndSetup();
            _tabPages[1] = BuildTabFlightAndDisplay();
            _tabPages[2] = BuildTabSessionLog();
            for (int i = 0; i < 3; ++i)
            {
                bodyHost.Children.Add(_tabPages[i]);
            }
            Grid.SetRow(bodyHost, 1);
            layout.Children.Add(bodyHost);

            // Bottom Footer Bar
            Border footBar = new Border();
            footBar.BorderThickness = new Thickness(0, 1, 0, 0);
            footBar.BorderBrush = BrushFromHex("#2AF5A623");
            footBar.Background = BrushFromHex("#8807090D");
            footBar.Padding = new Thickness(20, 10, 20, 10);

            StackPanel footStack = new StackPanel();
            Grid btnGrid = new Grid();
            ColumnDefinition fc0 = new ColumnDefinition(); fc0.Width = new GridLength(1.6, GridUnitType.Star);
            ColumnDefinition fc1 = new ColumnDefinition(); fc1.Width = new GridLength(1.0, GridUnitType.Star);
            btnGrid.ColumnDefinitions.Add(fc0);
            btnGrid.ColumnDefinitions.Add(fc1);

            _btnLaunch = new Button();
            _btnLaunch.Content = "LAUNCH SIMULATOR";
            _btnLaunch.Height = 40;
            _btnLaunch.Style = (Style)_styles["GoldPrimaryButton"];
            _btnLaunch.Margin = new Thickness(0, 0, 10, 0);
            _btnLaunch.IsEnabled = (_win == null);
            _btnLaunch.Click += (s, e) => { OnLaunchOrStopClicked(); };
            Grid.SetColumn(_btnLaunch, 0);
            btnGrid.Children.Add(_btnLaunch);

            _btnRescan = new Button();
            _btnRescan.Content = "RE-SCAN HARDWARE";
            _btnRescan.Height = 40;
            _btnRescan.Style = (Style)_styles["GlassSecondaryButton"];
            _btnRescan.Click += (s, e) => { RefreshProbeAsync(false); };
            Grid.SetColumn(_btnRescan, 1);
            btnGrid.Children.Add(_btnRescan);

            footStack.Children.Add(btnGrid);

            _txtStatus = new TextBlock();
            _txtStatus.Margin = new Thickness(2, 7, 2, 0);
            _txtStatus.FontFamily = new System.Windows.Media.FontFamily("Segoe UI");
            _txtStatus.FontSize = 11;
            _txtStatus.Foreground = BrushFromHex("#B8C4D4");
            _txtStatus.TextTrimming = TextTrimming.CharacterEllipsis;
            _txtStatus.Text = "Inspecting game data, DJI Goggles 3, and GPU encoders...";
            footStack.Children.Add(_txtStatus);

            footBar.Child = footStack;
            Grid.SetRow(footBar, 2);
            layout.Children.Add(footBar);

            return deck;
        }

        private UIElement BuildTabPlayAndSetup()
        {
            ScrollViewer sv = CreateStyledScroll();
            StackPanel stack = new StackPanel();
            sv.Content = stack;

            // 1. Game Data Mirror Card
            Border pathCard = MakeGlassCard();
            pathCard.Margin = new Thickness(0, 4, 0, 10);
            StackPanel pcStack = new StackPanel();

            Grid pcTop = new Grid();
            pcTop.Children.Add(MakeSectionHeader("GAME DATA FOLDER (PLAYGTA5-OFFLINE)"));

            Border edBadge = new Border();
            edBadge.HorizontalAlignment = HorizontalAlignment.Right;
            edBadge.CornerRadius = new CornerRadius(5);
            edBadge.Background = BrushFromHex("#22F5A623");
            edBadge.BorderBrush = BrushFromHex("#77F5A623");
            edBadge.BorderThickness = new Thickness(1);
            edBadge.Padding = new Thickness(8, 2, 8, 2);
            _badgeGame = new TextBlock();
            _badgeGame.FontFamily = new System.Windows.Media.FontFamily("Segoe UI Bold");
            _badgeGame.FontSize = 10;
            _badgeGame.Foreground = BrushFromHex("#FFD54F");
            _badgeGame.Text = "CHECKING...";
            edBadge.Child = _badgeGame;
            pcTop.Children.Add(edBadge);
            pcStack.Children.Add(pcTop);

            Grid pcRow = new Grid();
            pcRow.Margin = new Thickness(0, 8, 0, 0);
            ColumnDefinition gc0 = new ColumnDefinition(); gc0.Width = new GridLength(1, GridUnitType.Star);
            ColumnDefinition gc1 = new ColumnDefinition(); gc1.Width = GridLength.Auto;
            ColumnDefinition gc2 = new ColumnDefinition(); gc2.Width = GridLength.Auto;
            pcRow.ColumnDefinitions.Add(gc0);
            pcRow.ColumnDefinitions.Add(gc1);
            pcRow.ColumnDefinitions.Add(gc2);

            Border pathBox = new Border();
            pathBox.CornerRadius = new CornerRadius(7);
            pathBox.Background = BrushFromHex("#8806080C");
            pathBox.BorderBrush = BrushFromHex("#33FFFFFF");
            pathBox.BorderThickness = new Thickness(1);
            pathBox.Padding = new Thickness(10, 7, 10, 7);
            pathBox.Margin = new Thickness(0, 0, 8, 0);
            _txtGamePath = new TextBlock();
            _txtGamePath.FontFamily = new System.Windows.Media.FontFamily("Consolas, Segoe UI");
            _txtGamePath.FontSize = 11.5;
            _txtGamePath.Foreground = BrushFromHex("#E6ECF4");
            _txtGamePath.TextTrimming = TextTrimming.CharacterEllipsis;
            _txtGamePath.VerticalAlignment = VerticalAlignment.Center;
            pathBox.Child = _txtGamePath;
            Grid.SetColumn(pathBox, 0);
            pcRow.Children.Add(pathBox);

            Button btnBrowse = new Button();
            btnBrowse.Content = "BROWSE...";
            btnBrowse.Style = (Style)_styles["GlassSecondaryButton"];
            btnBrowse.Padding = new Thickness(13, 7, 13, 7);
            btnBrowse.Margin = new Thickness(0, 0, 6, 0);
            btnBrowse.Click += (s, e) => { BrowseGameFolder(); };
            Grid.SetColumn(btnBrowse, 1);
            pcRow.Children.Add(btnBrowse);

            _btnPatchWasm = new Button();
            _btnPatchWasm.Content = "PATCH WASM";
            _btnPatchWasm.Style = (Style)_styles["GlassSecondaryButton"];
            _btnPatchWasm.Padding = new Thickness(12, 7, 12, 7);
            _btnPatchWasm.IsEnabled = false;
            _btnPatchWasm.Click += (s, e) => { RunPatchWasmAsync(); };
            Grid.SetColumn(_btnPatchWasm, 2);
            pcRow.Children.Add(_btnPatchWasm);

            pcStack.Children.Add(pcRow);
            pathCard.Child = pcStack;
            stack.Children.Add(pathCard);

            // 2. Mode Hero Cards
            stack.Children.Add(MakeSectionHeader("FLIGHT & COMBAT MODE"));
            Grid modeGrid = new Grid();
            modeGrid.Margin = new Thickness(0, 6, 0, 10);
            for (int c = 0; c < 3; ++c)
            {
                ColumnDefinition mc = new ColumnDefinition();
                mc.Width = new GridLength(1, GridUnitType.Star);
                modeGrid.ColumnDefinitions.Add(mc);
            }

            string[] mTitles = new string[] { "BOMB WAR", "LIFTOFF ACRO", "STANDARD FPV" };
            string[] mDescs = new string[]
            {
                "Liftoff 500 Hz physics, impact detonations & 5-Wave Invasion.",
                "Pure quaternion acro & freestyle tuning over Los Santos.",
                "Horizon auto-level cruise with Betaflight rates."
            };
            int[] mValues = new int[] { 2, 1, 0 };

            for (int i = 0; i < 3; ++i)
            {
                int modeVal = mValues[i];
                Border card = new Border();
                card.CornerRadius = new CornerRadius(10);
                card.BorderThickness = new Thickness(1.5);
                card.Padding = new Thickness(12, 10, 12, 10);
                card.Cursor = Cursors.Hand;
                card.Margin = new Thickness(i == 0 ? 0 : 5, 0, i == 2 ? 0 : 5, 0);

                StackPanel cs = new StackPanel();
                TextBlock mt = new TextBlock();
                mt.Text = mTitles[i];
                mt.FontFamily = new System.Windows.Media.FontFamily("Segoe UI Bold");
                mt.FontSize = 13.5;
                mt.Foreground = System.Windows.Media.Brushes.White;
                mt.Margin = new Thickness(0, 0, 0, 4);
                cs.Children.Add(mt);

                TextBlock md = new TextBlock();
                md.Text = mDescs[i];
                md.FontFamily = new System.Windows.Media.FontFamily("Segoe UI");
                md.FontSize = 11;
                md.Foreground = BrushFromHex("#AAB6C6");
                md.TextWrapping = TextWrapping.Wrap;
                cs.Children.Add(md);

                card.Child = cs;
                card.MouseLeftButtonDown += (s, e) =>
                {
                    _cfg.FlightMode = modeVal;
                    SaveConfig();
                    SyncUiFromConfig();
                    e.Handled = true;
                };
                _modeCards[modeVal] = card;
                Grid.SetColumn(card, i);
                modeGrid.Children.Add(card);
            }
            stack.Children.Add(modeGrid);

            // 3. Display Output Card
            Border dispCard = MakeGlassCard();
            dispCard.Margin = new Thickness(0, 0, 0, 10);
            StackPanel ds = new StackPanel();
            ds.Children.Add(MakeSectionHeader("DISPLAY OUTPUT & HEADSET"));
            WrapPanel dispWrap = new WrapPanel();
            dispWrap.Margin = new Thickness(0, 8, 0, 0);
            string[] dispLabels = new string[]
            {
                "GOGGLES 3 \u2014 3D STEREO",
                "GOGGLES 3 \u2014 2D 1080P",
                "PC MONITOR ONLY"
            };
            for (int i = 0; i < dispLabels.Length; ++i)
            {
                int cap = i;
                Button b = MakePillButton(dispLabels[i], () =>
                {
                    _cfg.DisplayOutput = cap;
                    SaveConfig();
                    SyncUiFromConfig();
                });
                _displayPills[i] = b;
                dispWrap.Children.Add(b);
            }
            ds.Children.Add(dispWrap);
            dispCard.Child = ds;
            stack.Children.Add(dispCard);

            // 4. In-Game Hotkeys Strip
            Border keyCard = MakeGlassCard();
            StackPanel ks = new StackPanel();
            ks.Children.Add(MakeSectionHeader("IN-GAME HOTKEYS & GOGGLE 5-WAY"));
            WrapPanel kWrap = new WrapPanel();
            kWrap.Margin = new Thickness(0, 7, 0, 0);
            kWrap.Children.Add(MakeKeycapBadge("SPACE", "Arm / Disarm"));
            kWrap.Children.Add(MakeKeycapBadge("M / 5D", "OSD Menu"));
            kWrap.Children.Add(MakeKeycapBadge("E", "Airburst Blast"));
            kWrap.Children.Add(MakeKeycapBadge("T", "Deploy Tanks"));
            kWrap.Children.Add(MakeKeycapBadge("C", "RC3 Wizard"));
            kWrap.Children.Add(MakeKeycapBadge("R", "Respawn"));
            kWrap.Children.Add(MakeKeycapBadge("F8", "Free Cam"));
            ks.Children.Add(kWrap);
            keyCard.Child = ks;
            stack.Children.Add(keyCard);

            return sv;
        }

        private UIElement BuildTabFlightAndDisplay()
        {
            ScrollViewer sv = CreateStyledScroll();
            StackPanel stack = new StackPanel();
            sv.Content = stack;

            // 1. Graphics Quality + Map
            Border gfxCard = MakeGlassCard();
            gfxCard.Margin = new Thickness(0, 4, 0, 10);
            StackPanel gs = new StackPanel();
            gs.Children.Add(MakeSectionHeader("WEBGPU RENDER QUALITY & WORLD MAP"));

            gs.Children.Add(MakeSubLabel("Render Resolution Preset"));
            WrapPanel qWrap = new WrapPanel();
            qWrap.Margin = new Thickness(0, 5, 0, 6);
            string[] qLabels = new string[] { "ULTRA FPS 540P", "FAST 720P", "BALANCED 900P", "FIDELITY 1080P", "ULTRA 1080P" };
            for (int i = 0; i < qLabels.Length; ++i)
            {
                int cap = i;
                Button b = MakePillButton(qLabels[i], () =>
                {
                    _cfg.QualityIdx = cap;
                    SaveConfig();
                    SyncUiFromConfig();
                });
                _qualityPills[i] = b;
                qWrap.Children.Add(b);
            }
            gs.Children.Add(qWrap);

            gs.Children.Add(MakeSubLabel("World Map"));
            WrapPanel mapWrap = new WrapPanel();
            mapWrap.Margin = new Thickness(0, 5, 0, 0);
            string[] mapLabels = new string[] { "LOS SANTOS (GTA V)", "TEST MAP (GTA VI)" };
            for (int i = 0; i < mapLabels.Length; ++i)
            {
                int cap = i;
                Button b = MakePillButton(mapLabels[i], () =>
                {
                    _cfg.MapIdx = cap;
                    SaveConfig();
                    SyncUiFromConfig();
                });
                _mapPills[i] = b;
                mapWrap.Children.Add(b);
            }
            gs.Children.Add(mapWrap);
            gfxCard.Child = gs;
            stack.Children.Add(gfxCard);

            // 2. Capture Monitor Card
            Border monCard = MakeGlassCard();
            monCard.Margin = new Thickness(0, 0, 0, 10);
            StackPanel ms = new StackPanel();
            ms.Children.Add(MakeSectionHeader("CAPTURE DISPLAY MONITOR"));
            WrapPanel monWrap = new WrapPanel();
            monWrap.Margin = new Thickness(0, 6, 0, 0);
            WinForms.Screen[] screens = WinForms.Screen.AllScreens;
            for (int i = 0; i < screens.Length; ++i)
            {
                int cap = i;
                WinForms.Screen sc = screens[i];
                string lbl = string.Format("DISPLAY {0}: {1}x{2}{3}", i + 1, sc.Bounds.Width, sc.Bounds.Height, sc.Primary ? " [PRIMARY]" : "");
                Button b = MakePillButton(lbl, () =>
                {
                    _cfg.MonitorIdx = cap;
                    SaveConfig();
                    SyncUiFromConfig();
                });
                _monitorPills.Add(b);
                monWrap.Children.Add(b);
            }
            if (_monitorPills.Count == 0)
            {
                Button b = MakePillButton("DISPLAY 1: PRIMARY", () => { _cfg.MonitorIdx = 0; SyncUiFromConfig(); });
                _monitorPills.Add(b);
                monWrap.Children.Add(b);
            }
            ms.Children.Add(monWrap);
            monCard.Child = ms;
            stack.Children.Add(monCard);

            // 3. Hardware & System Readiness
            Border hwCard = MakeGlassCard();
            StackPanel hs = new StackPanel();
            hs.Children.Add(MakeSectionHeader("HARDWARE & TOOLCHAIN READINESS"));

            hs.Children.Add(BuildHardwareRow("DJI Goggles 3 USB ADB", out _hwGogglesBadge, out _hwGogglesDetail));

            Button btnBrowseFf = new Button();
            btnBrowseFf.Content = "BROWSE FFMPEG...";
            btnBrowseFf.Style = (Style)_styles["GlassSecondaryButton"];
            btnBrowseFf.Padding = new Thickness(10, 4, 10, 4);
            btnBrowseFf.FontSize = 10.5;
            btnBrowseFf.Margin = new Thickness(6, 0, 0, 0);
            btnBrowseFf.Click += (s, e) => { BrowseFfmpegExe(); };

            _btnInstallFfmpeg = new Button();
            _btnInstallFfmpeg.Content = "INSTALL FFMPEG";
            _btnInstallFfmpeg.Style = (Style)_styles["GlassSecondaryButton"];
            _btnInstallFfmpeg.Padding = new Thickness(10, 4, 10, 4);
            _btnInstallFfmpeg.FontSize = 10.5;
            _btnInstallFfmpeg.Margin = new Thickness(6, 0, 0, 0);
            _btnInstallFfmpeg.Click += (s, e) => { InstallFfmpegWinget(); };

            hs.Children.Add(BuildHardwareRow("FFmpeg GPU Encoder", out _hwEncoderBadge, out _hwEncoderDetail, btnBrowseFf, _btnInstallFfmpeg));
            hs.Children.Add(BuildHardwareRow("Chromium WebGPU Browser", out _hwBrowserBadge, out _hwBrowserDetail));

            WrapPanel utilBtns = new WrapPanel();
            utilBtns.Margin = new Thickness(0, 10, 0, 0);
            Button btnShortcut = new Button();
            btnShortcut.Content = "CREATE DESKTOP SHORTCUT";
            btnShortcut.Style = (Style)_styles["GlassSecondaryButton"];
            btnShortcut.Padding = new Thickness(12, 6, 12, 6);
            btnShortcut.Margin = new Thickness(0, 0, 8, 0);
            btnShortcut.Click += (s, e) => { CreateDesktopShortcut(); };
            Button btnFolder = new Button();
            btnFolder.Content = "OPEN INSTALL FOLDER";
            btnFolder.Style = (Style)_styles["GlassSecondaryButton"];
            btnFolder.Padding = new Thickness(12, 6, 12, 6);
            btnFolder.Click += (s, e) => { try { Process.Start("explorer.exe", _installRoot); } catch { } };
            utilBtns.Children.Add(btnShortcut);
            utilBtns.Children.Add(btnFolder);
            hs.Children.Add(utilBtns);

            hwCard.Child = hs;
            stack.Children.Add(hwCard);

            return sv;
        }

        private UIElement BuildTabSessionLog()
        {
            Border logCard = MakeGlassCard();
            logCard.Margin = new Thickness(0, 4, 0, 4);

            DockPanel dock = new DockPanel();
            StackPanel hdr = new StackPanel();
            hdr.Orientation = Orientation.Horizontal;
            hdr.Margin = new Thickness(0, 0, 0, 8);

            hdr.Children.Add(MakeSectionHeader("LIVE BRIDGE & LAUNCHER TELEMETRY"));

            Button copyBtn = new Button();
            copyBtn.Content = "COPY LOG";
            copyBtn.Style = (Style)_styles["GlassSecondaryButton"];
            copyBtn.Padding = new Thickness(10, 4, 10, 4);
            copyBtn.FontSize = 10.5;
            copyBtn.Margin = new Thickness(14, -2, 6, 0);
            copyBtn.Click += (s, e) =>
            {
                try
                {
                    Clipboard.SetText(_logBox.Text);
                    AppendLog("Session log copied to clipboard.");
                }
                catch { }
            };
            hdr.Children.Add(copyBtn);

            Button clearBtn = new Button();
            clearBtn.Content = "CLEAR LOG";
            clearBtn.Style = (Style)_styles["GlassSecondaryButton"];
            clearBtn.Padding = new Thickness(10, 4, 10, 4);
            clearBtn.FontSize = 10.5;
            clearBtn.Margin = new Thickness(0, -2, 0, 0);
            clearBtn.Click += (s, e) => { _logBox.Clear(); };
            hdr.Children.Add(clearBtn);

            DockPanel.SetDock(hdr, Dock.Top);
            dock.Children.Add(hdr);

            _logBox = new TextBox();
            _logBox.Background = BrushFromHex("#AA05070B");
            _logBox.Foreground = BrushFromHex("#CBD5E1");
            _logBox.BorderBrush = BrushFromHex("#28FFFFFF");
            _logBox.BorderThickness = new Thickness(1);
            _logBox.FontFamily = new System.Windows.Media.FontFamily("Consolas");
            _logBox.FontSize = 11.5;
            _logBox.Padding = new Thickness(8);
            _logBox.IsReadOnly = true;
            _logBox.TextWrapping = TextWrapping.Wrap;
            _logBox.VerticalScrollBarVisibility = ScrollBarVisibility.Auto;
            _logBox.MinHeight = 420;
            dock.Children.Add(_logBox);

            logCard.Child = dock;
            return logCard;
        }

        private Grid BuildHardwareRow(string title, out TextBlock badge, out TextBlock detail, params UIElement[] buttons)
        {
            Grid g = new Grid();
            g.Margin = new Thickness(0, 7, 0, 2);
            g.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(175) });
            g.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(96) });
            g.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            g.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

            TextBlock lbl = new TextBlock();
            lbl.Text = title;
            lbl.FontFamily = new System.Windows.Media.FontFamily("Segoe UI Semibold");
            lbl.FontSize = 11.5;
            lbl.Foreground = BrushFromHex("#E2E8F0");
            lbl.VerticalAlignment = VerticalAlignment.Center;
            Grid.SetColumn(lbl, 0);
            g.Children.Add(lbl);

            Border bWrap = new Border();
            bWrap.CornerRadius = new CornerRadius(5);
            bWrap.Background = BrushFromHex("#1AFFFFFF");
            bWrap.Padding = new Thickness(6, 2, 6, 2);
            bWrap.Margin = new Thickness(0, 0, 8, 0);
            bWrap.VerticalAlignment = VerticalAlignment.Center;
            badge = new TextBlock();
            badge.Text = "PROBING";
            badge.FontFamily = new System.Windows.Media.FontFamily("Segoe UI Bold");
            badge.FontSize = 9.5;
            badge.Foreground = BrushFromHex("#FFD54F");
            badge.TextAlignment = TextAlignment.Center;
            bWrap.Child = badge;
            Grid.SetColumn(bWrap, 1);
            g.Children.Add(bWrap);

            detail = new TextBlock();
            detail.Text = "Scanning...";
            detail.FontFamily = new System.Windows.Media.FontFamily("Segoe UI");
            detail.FontSize = 11;
            detail.Foreground = BrushFromHex("#9AA5B4");
            detail.TextTrimming = TextTrimming.CharacterEllipsis;
            detail.VerticalAlignment = VerticalAlignment.Center;
            Grid.SetColumn(detail, 2);
            g.Children.Add(detail);

            StackPanel bp = new StackPanel();
            bp.Orientation = Orientation.Horizontal;
            foreach (UIElement el in buttons) bp.Children.Add(el);
            Grid.SetColumn(bp, 3);
            g.Children.Add(bp);

            return g;
        }

        public void SelectTab(int idx)
        {
            for (int i = 0; i < 3; ++i)
            {
                if (_tabPages[i] != null) _tabPages[i].Visibility = (i == idx) ? Visibility.Visible : Visibility.Collapsed;
                if (_tabBtns[i] != null) _tabBtns[i].Tag = (i == idx) ? "Active" : "";
            }
        }

        private void SyncUiFromConfig()
        {
            if (_updatingUi) return;
            _updatingUi = true;
            try
            {
                foreach (KeyValuePair<int, Border> kv in _modeCards)
                {
                    bool act = (kv.Key == _cfg.FlightMode);
                    kv.Value.Background = act ? BrushFromHex("#33F5A623") : BrushFromHex("#18FFFFFF");
                    kv.Value.BorderBrush = act ? BrushFromHex("#FFF5A623") : BrushFromHex("#2EFFFFFF");
                }
                if (_heroModeHint != null)
                {
                    _heroModeHint.Text = _cfg.FlightMode == 2
                        ? "BOMB WAR & 5-WAVE INVASION"
                        : (_cfg.FlightMode == 1 ? "LIFTOFF 500 HZ ACRO" : "STANDARD FPV CRUISE");
                }
                SetActivePills(_displayPills, _cfg.DisplayOutput);
                SetActivePills(_qualityPills, _cfg.QualityIdx);
                SetActivePills(_mapPills, _cfg.MapIdx);
                SetActivePills(_monitorPills.ToArray(), Math.Min(_cfg.MonitorIdx, Math.Max(0, _monitorPills.Count - 1)));
            }
            finally
            {
                _updatingUi = false;
            }
        }

        private AppConfig LoadConfig()
        {
            try
            {
                if (File.Exists(_configPath))
                {
                    string json = File.ReadAllText(_configPath, Encoding.UTF8);
                    JavaScriptSerializer js = new JavaScriptSerializer();
                    AppConfig loaded = js.Deserialize<AppConfig>(json);
                    if (loaded != null)
                    {
                        if (loaded.PreferredHttpPort <= 0) loaded.PreferredHttpPort = 8755;
                        if (loaded.PreferredWsPort <= 0) loaded.PreferredWsPort = 8756;
                        return loaded;
                    }
                }
            }
            catch { }
            return new AppConfig();
        }

        private void SaveConfig()
        {
            try
            {
                Directory.CreateDirectory(_dataDir);
                JavaScriptSerializer js = new JavaScriptSerializer();
                File.WriteAllText(_configPath, js.Serialize(_cfg), Encoding.UTF8);
            }
            catch { }
        }

        private void AppendLog(string msg)
        {
            if (_logBox == null) return;
            string line = string.Format("[{0:HH:mm:ss}] {1}", DateTime.Now, msg);
            if (_uiDisp != null && !_uiDisp.CheckAccess())
            {
                _uiDisp.BeginInvoke(new Action(delegate { AppendLog(msg); }));
                return;
            }
            _logBox.AppendText(line + Environment.NewLine);
            _logBox.ScrollToEnd();
        }

        private void SetStatus(string s)
        {
            if (_txtStatus == null) return;
            if (_uiDisp != null && !_uiDisp.CheckAccess())
            {
                _uiDisp.BeginInvoke(new Action(delegate { _txtStatus.Text = s; }));
            }
            else
            {
                _txtStatus.Text = s;
            }
        }

        private void RefreshProbeAsync(bool autoLaunchAfter)
        {
            if (_isProbing) return;
            _isProbing = true;
            SetStatus("Inspecting game data, DJI Goggles 3, and GPU encoders...");

            Task.Run(delegate
            {
                ProbeResult res = RunProbe();
                _uiDisp.BeginInvoke(new Action(delegate
                {
                    _probe = res;
                    _isProbing = false;
                    ApplyProbeToUi(res);
                    if (autoLaunchAfter && !_isRunning && _btnLaunch.IsEnabled)
                    {
                        StartSimulatorAsync();
                    }
                }));
            });
        }

        private ProbeResult RunProbe()
        {
            ProbeResult r = new ProbeResult();
            string[] gameCandidates = new string[] { _cfg.GameDir, _installRoot };
            foreach (string gc in gameCandidates)
            {
                string resolved = PathHelper.ResolveMirrorRoot(gc);
                if (resolved != null)
                {
                    r.GameMirrorRoot = resolved;
                    break;
                }
            }
            if (r.GameMirrorRoot != null)
            {
                r.HasSourceWasm = File.Exists(Path.Combine(r.GameMirrorRoot, "b", "8b0b5899ed", "game.wasm"));
            }
            r.HasPatchedWasm = File.Exists(Path.Combine(_dataDir, "patched", "game.wasm")) ||
                               File.Exists(Path.Combine(_installRoot, "patched", "game.wasm"));

            // ADB Goggles probe
            if (!string.IsNullOrEmpty(_adbExe) && File.Exists(_adbExe))
            {
                int ec;
                string err;
                PathHelper.RunProcessCapture(_adbExe, new string[] { "start-server" }, 4000, out ec, out err);
                string devs = PathHelper.RunProcessCapture(_adbExe, new string[] { "devices" }, 4000, out ec, out err);
                foreach (string rawLine in devs.Split(new char[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries))
                {
                    string ln = rawLine.Trim();
                    if (ln.StartsWith("List of devices") || ln.Length == 0) continue;
                    string[] tok = ln.Split(new char[] { ' ', '\t' }, StringSplitOptions.RemoveEmptyEntries);
                    if (tok.Length >= 2 && tok[1] == "device")
                    {
                        string cand = tok[0];
                        string chk = PathHelper.RunProcessCapture(_adbExe, new string[] { "-s", cand, "shell", "test -e /proc/display/status -a -x /system/bin/dji_glasses && echo G3_OK" }, 3000, out ec, out err);
                        if (chk.Contains("G3_OK"))
                        {
                            r.GogglesSerial = cand;
                            string uid = PathHelper.RunProcessCapture(_adbExe, new string[] { "-s", cand, "shell", "id -u" }, 3000, out ec, out err).Trim();
                            string enf = PathHelper.RunProcessCapture(_adbExe, new string[] { "-s", cand, "shell", "cat /sys/fs/selinux/enforce 2>/dev/null" }, 3000, out ec, out err).Trim();
                            r.GogglesRooted = (uid == "0");
                            r.GogglesSelinuxPermissive = (enf == "0");
                            break;
                        }
                    }
                }
            }

            // FFmpeg + GPU encoder probe via g3_bridge_rs --probe-encoders
            if (!string.IsNullOrEmpty(_bridgeExe) && File.Exists(_bridgeExe))
            {
                int ec;
                string err;
                List<string> probeArgs = new List<string>();
                probeArgs.Add("--probe-encoders");
                if (!string.IsNullOrEmpty(_cfg.FfmpegPath) && File.Exists(_cfg.FfmpegPath))
                {
                    probeArgs.Add("--ffmpeg");
                    probeArgs.Add(_cfg.FfmpegPath);
                }
                string outJson = PathHelper.RunProcessCapture(_bridgeExe, probeArgs.ToArray(), 8000, out ec, out err);
                try
                {
                    JavaScriptSerializer js = new JavaScriptSerializer();
                    Dictionary<string, object> d = js.Deserialize<Dictionary<string, object>>(outJson);
                    if (d != null)
                    {
                        r.FfmpegPath = d.ContainsKey("ffmpeg") ? Convert.ToString(d["ffmpeg"]) : "";
                        r.RecommendedEncoder = d.ContainsKey("recommended") ? Convert.ToString(d["recommended"]) : "";
                    }
                }
                catch { }
            }

            r.BrowserPath = PathHelper.FindBrowserExe();
            return r;
        }

        private void ApplyProbeToUi(ProbeResult r)
        {
            if (r.GameMirrorRoot != null && r.HasSourceWasm)
            {
                _txtGamePath.Text = r.GameMirrorRoot;
                SetLed(_dotGame, 1);
                SetLed(_dotWasm, r.HasPatchedWasm ? 1 : 2);
                _badgeGame.Text = r.HasPatchedWasm ? "PATCHED READY" : "NEEDS PATCH";
                _badgeGame.Foreground = BrushFromHex(r.HasPatchedWasm ? "#69F0AE" : "#FFD54F");
                _btnPatchWasm.IsEnabled = true;
            }
            else
            {
                _txtGamePath.Text = string.IsNullOrEmpty(_cfg.GameDir) ? "Select playgta5-offline folder..." : _cfg.GameDir;
                SetLed(_dotGame, 0);
                SetLed(_dotWasm, 0);
                _badgeGame.Text = "NOT SET";
                _badgeGame.Foreground = BrushFromHex("#FF5252");
                _btnPatchWasm.IsEnabled = false;
            }

            if (!string.IsNullOrEmpty(r.GogglesSerial))
            {
                if (r.GogglesRooted && r.GogglesSelinuxPermissive)
                {
                    SetLed(_dotGoggles, 1);
                    _hwGogglesBadge.Text = "CONNECTED";
                    _hwGogglesBadge.Foreground = BrushFromHex("#69F0AE");
                    _hwGogglesDetail.Text = string.Format("Rooted + Permissive (Serial {0})", r.GogglesSerial);
                }
                else
                {
                    SetLed(_dotGoggles, 2);
                    _hwGogglesBadge.Text = "NEEDS ROOT";
                    _hwGogglesBadge.Foreground = BrushFromHex("#FFD54F");
                    _hwGogglesDetail.Text = string.Format("Detected {0} (uid0={1}, permissive={2})", r.GogglesSerial, r.GogglesRooted, r.GogglesSelinuxPermissive);
                }
            }
            else
            {
                SetLed(_dotGoggles, 2);
                _hwGogglesBadge.Text = "PC MODE";
                _hwGogglesBadge.Foreground = BrushFromHex("#90CAF9");
                _hwGogglesDetail.Text = string.IsNullOrEmpty(_adbExe) ? "adb.exe not found in tools/" : "No Goggles 3 on USB ADB (PC monitor ready)";
            }

            if (!string.IsNullOrEmpty(r.FfmpegPath))
            {
                SetLed(_dotEncoder, 1);
                string encLabel = string.IsNullOrEmpty(r.RecommendedEncoder) ? "READY" : r.RecommendedEncoder.ToUpperInvariant();
                _hwEncoderBadge.Text = encLabel;
                _hwEncoderBadge.Foreground = BrushFromHex("#69F0AE");
                _hwEncoderDetail.Text = r.FfmpegPath;
                _btnInstallFfmpeg.Visibility = Visibility.Collapsed;
            }
            else
            {
                SetLed(_dotEncoder, 2);
                _hwEncoderBadge.Text = "OPTIONAL";
                _hwEncoderBadge.Foreground = BrushFromHex("#FFD54F");
                _hwEncoderDetail.Text = "Needed for Goggles 3 USB stream";
                _btnInstallFfmpeg.Visibility = Visibility.Visible;
            }

            if (!string.IsNullOrEmpty(r.BrowserPath))
            {
                _hwBrowserBadge.Text = "READY";
                _hwBrowserBadge.Foreground = BrushFromHex("#69F0AE");
                _hwBrowserDetail.Text = r.BrowserPath;
            }
            else
            {
                _hwBrowserBadge.Text = "MISSING";
                _hwBrowserBadge.Foreground = BrushFromHex("#FF5252");
                _hwBrowserDetail.Text = "Install Google Chrome or Microsoft Edge (WebGPU required)";
            }

            bool canLaunch = (r.GameMirrorRoot != null && r.HasSourceWasm) && !string.IsNullOrEmpty(r.BrowserPath) && !string.IsNullOrEmpty(_serveExe);
            if (!_isRunning)
            {
                _btnLaunch.IsEnabled = canLaunch;
                SetStatus(canLaunch
                    ? "Ready. Bomb War (Liftoff 500 Hz) selected — click LAUNCH SIMULATOR."
                    : "Point to playgta5-offline folder to unlock LAUNCH SIMULATOR.");
            }
        }

        private void BrowseGameFolder()
        {
            using (WinForms.FolderBrowserDialog dlg = new WinForms.FolderBrowserDialog())
            {
                dlg.Description = "Select your GTA5Webport (playgta5-offline) folder";
                if (!string.IsNullOrEmpty(_cfg.GameDir) && Directory.Exists(_cfg.GameDir))
                {
                    dlg.SelectedPath = _cfg.GameDir;
                }
                if (dlg.ShowDialog() == WinForms.DialogResult.OK)
                {
                    string resolved = PathHelper.ResolveMirrorRoot(dlg.SelectedPath);
                    if (resolved == null)
                    {
                        MessageBox.Show(
                            "Could not find b\\8b0b5899ed\\game.wasm inside that folder.\nPlease select the folder containing playgta5-offline or mirror\\playgta5.com.",
                            "Invalid Game Data Folder",
                            MessageBoxButton.OK,
                            MessageBoxImage.Warning);
                        return;
                    }
                    _cfg.GameDir = dlg.SelectedPath;
                    SaveConfig();
                    AppendLog("Game Data folder set: " + _cfg.GameDir);
                    RefreshProbeAsync(false);
                }
            }
        }

        private void BrowseFfmpegExe()
        {
            using (WinForms.OpenFileDialog dlg = new WinForms.OpenFileDialog())
            {
                dlg.Title = "Locate ffmpeg.exe";
                dlg.Filter = "ffmpeg.exe|ffmpeg.exe|Executable (*.exe)|*.exe";
                if (dlg.ShowDialog() == WinForms.DialogResult.OK)
                {
                    _cfg.FfmpegPath = dlg.FileName;
                    SaveConfig();
                    AppendLog("FFmpeg path set: " + _cfg.FfmpegPath);
                    RefreshProbeAsync(false);
                }
            }
        }

        private void InstallFfmpegWinget()
        {
            AppendLog("Opening Windows terminal to install Gyan.FFmpeg via winget...");
            try
            {
                Process.Start("cmd.exe", "/k winget install -e --id Gyan.FFmpeg");
            }
            catch (Exception ex)
            {
                AppendLog("Failed to launch winget: " + ex.Message);
            }
        }

        private void RunPatchWasmAsync()
        {
            if (_probe == null || string.IsNullOrEmpty(_probe.GameMirrorRoot) || string.IsNullOrEmpty(_serveExe)) return;
            _btnPatchWasm.IsEnabled = false;
            SetStatus("Patching game.wasm locally...");
            AppendLog("Running Rust WASM patcher...");
            string gameDir = _probe.GameMirrorRoot;
            Task.Run(delegate
            {
                int ec;
                string err;
                string outp = PathHelper.RunProcessCapture(
                    _serveExe,
                    new string[] { "--patch-wasm", "--game-dir", gameDir, "--data-dir", _dataDir },
                    60000,
                    out ec,
                    out err);
                _uiDisp.BeginInvoke(new Action(delegate
                {
                    if (ec == 0) AppendLog(outp.Trim());
                    else AppendLog("WASM patch error: " + err + " " + outp);
                    RefreshProbeAsync(false);
                }));
            });
        }

        private void CreateDesktopShortcut()
        {
            try
            {
                string desktop = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
                string lnkPath = Path.Combine(desktop, "GTA5 Bomb Drone FPV.lnk");
                Type shellType = Type.GetTypeFromProgID("WScript.Shell");
                object shell = Activator.CreateInstance(shellType);
                object lnk = shellType.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { lnkPath });
                Type lnkType = lnk.GetType();
                string exe = PathHelper.GetExePath();
                lnkType.InvokeMember("TargetPath", BindingFlags.SetProperty, null, lnk, new object[] { exe });
                lnkType.InvokeMember("Arguments", BindingFlags.SetProperty, null, lnk, new object[] { "-Engine liftoff -Bomb -HttpPort 8775 -WsPort 8776" });
                lnkType.InvokeMember("WorkingDirectory", BindingFlags.SetProperty, null, lnk, new object[] { _installRoot });
                lnkType.InvokeMember("IconLocation", BindingFlags.SetProperty, null, lnk, new object[] { exe + ",0" });
                lnkType.InvokeMember("Save", BindingFlags.InvokeMethod, null, lnk, null);
                AppendLog("Desktop shortcut updated: " + lnkPath);
                SetStatus("Desktop shortcut created: GTA5 Bomb Drone FPV");
            }
            catch (Exception ex)
            {
                AppendLog("Failed creating shortcut: " + ex.Message);
            }
        }

        private void OnLaunchOrStopClicked()
        {
            if (_isRunning)
            {
                AppendLog("Stopping simulator...");
                _stopRequested = true;
                StopAllProcesses();
            }
            else
            {
                StartSimulatorAsync();
            }
        }

        private void StartSimulatorAsync()
        {
            if (_probe == null || string.IsNullOrEmpty(_probe.GameMirrorRoot))
            {
                AppendLog("Cannot launch: Game Data folder is not set.");
                return;
            }
            SaveConfig();
            _isRunning = true;
            _stopRequested = false;
            _btnLaunch.Content = "STOP & RESTORE GOGGLES";
            _btnLaunch.Style = (Style)_styles["DangerGlassButton"];

            int flightMode = _cfg.FlightMode;
            int displayOutput = _cfg.DisplayOutput;
            int qualityIdx = _cfg.QualityIdx;
            int mapIdx = _cfg.MapIdx;
            int monitorIdx = _cfg.MonitorIdx;
            int prefHttp = _cfg.PreferredHttpPort;
            int prefWs = _cfg.PreferredWsPort;
            ProbeResult snap = _probe;

            Task.Run(delegate
            {
                RunSessionWorker(snap, flightMode, displayOutput, qualityIdx, mapIdx, monitorIdx, prefHttp, prefWs);
            });
        }

        private void RunSessionWorker(ProbeResult snap, int flightMode, int displayOutput, int qualityIdx, int mapIdx, int monitorIdx, int prefHttp, int prefWs)
        {
            try
            {
                int httpPort = PathHelper.PickFreePort(prefHttp > 0 ? prefHttp : 8755);
                int wsBase = (prefWs > 0 && prefWs != httpPort) ? prefWs : (httpPort + 1);
                int wsPort = PathHelper.PickFreePort(wsBase);
                if (wsPort == httpPort) wsPort = PathHelper.PickFreePort(httpPort + 1);
                int g3Port = 5820;

                if (!snap.HasPatchedWasm)
                {
                    SetStatus("Patching game.wasm...");
                    AppendLog("Auto-patching game.wasm into " + _dataDir + " ...");
                    int ec;
                    string err;
                    string patchOut = PathHelper.RunProcessCapture(
                        _serveExe,
                        new string[] { "--patch-wasm", "--game-dir", snap.GameMirrorRoot, "--data-dir", _dataDir },
                        60000, out ec, out err);
                    if (ec != 0) throw new Exception("WASM auto-patch failed: " + err + " " + patchOut);
                    AppendLog(patchOut.Trim());
                }

                // 1. Start serve_fpv_rs
                SetStatus("Starting local HTTP server...");
                List<string> srvArgs = new List<string>();
                srvArgs.Add("--port"); srvArgs.Add(httpPort.ToString());
                srvArgs.Add("--game-dir"); srvArgs.Add(snap.GameMirrorRoot);
                srvArgs.Add("--data-dir"); srvArgs.Add(_dataDir);
                srvArgs.Add("--web-dir"); srvArgs.Add(Path.Combine(_installRoot, "web"));
                if (flightMode == 2) srvArgs.Add("--orig-engine");

                AppendLog("[1/4] Starting serve_fpv_rs on http://127.0.0.1:" + httpPort + "/");
                _serveProc = StartHiddenProcess(_serveExe, srvArgs.ToArray(), "serve");
                WaitForPort("127.0.0.1", httpPort, _serveProc, 15000);

                // 2. Goggles 3 deploy + bridge
                bool useGoggles = (displayOutput != 2) && !string.IsNullOrEmpty(snap.GogglesSerial) && snap.GogglesRooted && snap.GogglesSelinuxPermissive;
                if (displayOutput != 2 && !useGoggles)
                {
                    AppendLog("WARNING: Goggles 3 not ready/connected; launching in PC Monitor mode.");
                }
                if (useGoggles && string.IsNullOrEmpty(snap.FfmpegPath))
                {
                    AppendLog("WARNING: ffmpeg.exe not found; falling back to PC Monitor mode.");
                    useGoggles = false;
                }

                if (useGoggles && !string.IsNullOrEmpty(_gogglesOutDir))
                {
                    _activeGogglesSerial = snap.GogglesSerial;
                    SetStatus("Deploying receiver to DJI Goggles 3...");
                    AppendLog("[2/4] Pushing receiver binaries to Goggles 3 (" + snap.GogglesSerial + ")...");
                    string g3Dir = "/data/local/tmp/gta5_fpv_rx";
                    int ec; string err;
                    PathHelper.RunProcessCapture(_adbExe, new string[] { "-s", snap.GogglesSerial, "shell", "killall g3_fpv_rx 2>/dev/null; mkdir -p " + g3Dir }, 5000, out ec, out err);
                    foreach (string f in new string[] { "g3_fpv_rx", "gta5_ui_hide.so", "g3hook.so", "start_g3_rx.sh", "stop_g3_rx.sh" })
                    {
                        string localFile = Path.Combine(_gogglesOutDir, f);
                        string pout = PathHelper.RunProcessCapture(_adbExe, new string[] { "-s", snap.GogglesSerial, "push", localFile, g3Dir + "/" + f }, 15000, out ec, out err);
                        if (ec != 0) throw new Exception("adb push failed for " + f + ": " + err + " " + pout);
                    }
                    PathHelper.RunProcessCapture(_adbExe, new string[] { "-s", snap.GogglesSerial, "shell", "chmod 755 " + g3Dir + "/g3_fpv_rx " + g3Dir + "/*.so " + g3Dir + "/*.sh && rm -f " + g3Dir + "/g3_fpv_rx.log" }, 5000, out ec, out err);

                    ProcessStartInfo rxPsi = new ProcessStartInfo();
                    rxPsi.FileName = _adbExe;
                    rxPsi.Arguments = PathHelper.FormatWinArgs(new string[] { "-s", snap.GogglesSerial, "shell", "setsid sh " + g3Dir + "/start_g3_rx.sh " + g3Port + " </dev/null >/dev/null 2>&1" });
                    rxPsi.UseShellExecute = false;
                    rxPsi.CreateNoWindow = true;
                    Process.Start(rxPsi);

                    bool rxReady = false;
                    for (int i = 0; i < 100 && !_stopRequested; i++)
                    {
                        Thread.Sleep(300);
                        string chk = PathHelper.RunProcessCapture(_adbExe, new string[] { "-s", snap.GogglesSerial, "shell", "grep -c 'listening on 127.0.0.1:" + g3Port + "' " + g3Dir + "/g3_fpv_rx.log 2>/dev/null" }, 3000, out ec, out err);
                        int cnt = 0;
                        if (int.TryParse(chk.Trim(), out cnt) && cnt >= 1) { rxReady = true; break; }
                    }
                    if (!rxReady) throw new Exception("Timed out waiting for g3_fpv_rx on Goggles 3.");

                    bool mode2d = (displayOutput == 1);
                    List<string> brArgs = new List<string>();
                    brArgs.Add("--goggles");
                    brArgs.Add("--serial"); brArgs.Add(snap.GogglesSerial);
                    brArgs.Add("--adb"); brArgs.Add(_adbExe);
                    brArgs.Add("--ffmpeg"); brArgs.Add(snap.FfmpegPath);
                    brArgs.Add("--monitor"); brArgs.Add(monitorIdx.ToString());
                    brArgs.Add("--encoder"); brArgs.Add("auto");
                    brArgs.Add("--fps"); brArgs.Add("60");
                    brArgs.Add("--ws-port"); brArgs.Add(wsPort.ToString());
                    brArgs.Add("--g3-port"); brArgs.Add(g3Port.ToString());
                    if (mode2d)
                    {
                        brArgs.Add("--h264");
                    }
                    else
                    {
                        brArgs.Add("--stereo");
                        brArgs.Add("--stereo-codec"); brArgs.Add("h264");
                        brArgs.Add("--mbps"); brArgs.Add("28");
                        brArgs.Add("--stream-res"); brArgs.Add("2560x720");
                    }
                    AppendLog("[3/4] Starting g3_bridge_rs (Monitor " + (monitorIdx + 1) + ", encoder auto)...");
                    _bridgeProc = StartHiddenProcess(_bridgeExe, brArgs.ToArray(), "bridge");
                }
                else
                {
                    AppendLog("[2/4] Skipping Goggles 3 USB deploy (PC Monitor mode).");
                    AppendLog("[3/4] Starting WebSocket telemetry bridge on ws://127.0.0.1:" + wsPort + " ...");
                    _bridgeProc = StartHiddenProcess(_bridgeExe, new string[] { "--ws-port", wsPort.ToString() }, "bridge");
                }

                // 3. Open Chrome/Edge WebGPU app (Bomb War runs Liftoff physics: engine=liftoff&bomb=1)
                string[] gfxNames = new string[] { "ultrafps", "fast", "balanced", "fidelity", "ultra" };
                string[] resVals = new string[] { "960x540", "1280x720", "1600x900", "1920x1080", "1920x1080" };
                string gfx = gfxNames[Math.Max(0, Math.Min(gfxNames.Length - 1, qualityIdx))];
                string res = resVals[Math.Max(0, Math.Min(resVals.Length - 1, qualityIdx))];
                string eng = (flightMode == 1 || flightMode == 2) ? "liftoff" : "standard";
                string bombQ = (flightMode == 2) ? "&bomb=1" : "";
                string mapQ = (mapIdx == 1) ? "&map=env_test" : "";
                string stereoArg = (displayOutput == 1) ? "0" : "1";
                string profileName = (flightMode == 2) ? "chrome_profile_bomb" : (flightMode == 1 ? "chrome_profile_liftoff" : "chrome_profile");
                _activeProfileDir = Path.Combine(_dataDir, profileName);
                Directory.CreateDirectory(_activeProfileDir);

                string url = string.Format(
                    "http://127.0.0.1:{0}/?mode=sandbox{1}{2}&engine={3}&gfx={4}&res={5}&fixed=1&fps=1&stereo={6}&ws={7}",
                    httpPort, mapQ, bombQ, eng, gfx, res, stereoArg, wsPort);

                AppendLog("[4/4] Launching simulator window: " + url);
                SetStatus("Simulator running — close browser window or click Stop when done.");

                ProcessStartInfo cPsi = new ProcessStartInfo();
                cPsi.FileName = snap.BrowserPath;
                cPsi.Arguments = PathHelper.FormatWinArgs(new string[]
                {
                    "--app=" + url,
                    "--user-data-dir=" + _activeProfileDir,
                    "--no-first-run",
                    "--no-default-browser-check",
                    "--window-size=1920,1080",
                    "--start-fullscreen"
                });
                _browserProc = Process.Start(cPsi);

                while (!_stopRequested)
                {
                    if (_serveProc != null && _serveProc.HasExited)
                    {
                        AppendLog("ERROR: serve_fpv_rs exited unexpectedly (code " + _serveProc.ExitCode + ").");
                        break;
                    }
                    if (_browserProc != null && _browserProc.HasExited)
                    {
                        Thread.Sleep(1000);
                        if (!IsBrowserProfileAlive(profileName)) break;
                    }
                    Thread.Sleep(500);
                }
            }
            catch (Exception ex)
            {
                AppendLog("LAUNCH ERROR: " + ex.Message);
            }
            finally
            {
                StopAllProcesses();
            }
        }

        private static bool IsBrowserProfileAlive(string profileName)
        {
            try
            {
                int ec; string err;
                string outp = PathHelper.RunProcessCapture("wmic.exe", new string[] { "process", "where", "name='chrome.exe' or name='msedge.exe'", "get", "CommandLine" }, 2500, out ec, out err);
                return outp.IndexOf(profileName, StringComparison.OrdinalIgnoreCase) >= 0;
            }
            catch
            {
                return false;
            }
        }

        private Process StartHiddenProcess(string exe, string[] args, string tag)
        {
            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = exe;
            psi.Arguments = PathHelper.FormatWinArgs(args);
            psi.WorkingDirectory = _installRoot;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            Process p = Process.Start(psi);
            p.OutputDataReceived += delegate(object s, DataReceivedEventArgs e)
            {
                if (!string.IsNullOrEmpty(e.Data)) AppendLog("[" + tag + "] " + e.Data);
            };
            p.ErrorDataReceived += delegate(object s, DataReceivedEventArgs e)
            {
                if (!string.IsNullOrEmpty(e.Data)) AppendLog("[" + tag + "!] " + e.Data);
            };
            p.BeginOutputReadLine();
            p.BeginErrorReadLine();
            return p;
        }

        private static void WaitForPort(string host, int port, Process proc, int timeoutMs)
        {
            Stopwatch sw = Stopwatch.StartNew();
            while (sw.ElapsedMilliseconds < timeoutMs)
            {
                if (proc != null && proc.HasExited)
                {
                    throw new Exception("Server exited early with code " + proc.ExitCode);
                }
                try
                {
                    using (TcpClient cl = new TcpClient())
                    {
                        IAsyncResult iar = cl.BeginConnect(host, port, null, null);
                        if (iar.AsyncWaitHandle.WaitOne(150))
                        {
                            cl.EndConnect(iar);
                            return;
                        }
                    }
                }
                catch { }
                Thread.Sleep(150);
            }
            throw new Exception("Timed out waiting for port " + port);
        }

        private void StopAllProcesses()
        {
            KillProcSafe(ref _bridgeProc);
            KillProcSafe(ref _serveProc);
            if (!string.IsNullOrEmpty(_activeGogglesSerial) && !string.IsNullOrEmpty(_adbExe) && File.Exists(_adbExe))
            {
                string ser = _activeGogglesSerial;
                _activeGogglesSerial = null;
                int ec; string err;
                AppendLog("Restoring DJI Goggles 3 UI...");
                PathHelper.RunProcessCapture(_adbExe, new string[] { "-s", ser, "shell", "sh /data/local/tmp/gta5_fpv_rx/stop_g3_rx.sh 2>/dev/null" }, 5000, out ec, out err);
            }

            if (_uiDisp != null)
            {
                _uiDisp.BeginInvoke(new Action(delegate
                {
                    _isRunning = false;
                    if (_btnLaunch != null)
                    {
                        _btnLaunch.Content = "LAUNCH SIMULATOR";
                        _btnLaunch.Style = (Style)_styles["GoldPrimaryButton"];
                    }
                    SetStatus("Stopped. Ready to fly.");
                    RefreshProbeAsync(false);
                }));
            }
        }

        private static void KillProcSafe(ref Process p)
        {
            if (p == null) return;
            try { if (!p.HasExited) p.Kill(); } catch { }
            try { p.Dispose(); } catch { }
            p = null;
        }

        // --- UI Factory Helpers (matching Lester's Revenge AAA Sunset Theme) ---

        private Border MakeStatusLedPill(string label, out System.Windows.Shapes.Ellipse ledOut)
        {
            Border b = new Border();
            b.CornerRadius = new CornerRadius(10);
            b.Background = BrushFromHex("#CC11141B");
            b.BorderBrush = BrushFromHex("#33FFFFFF");
            b.BorderThickness = new Thickness(1);
            b.Padding = new Thickness(8, 3, 9, 3);
            b.Margin = new Thickness(0, 0, 6, 5);

            StackPanel sp = new StackPanel();
            sp.Orientation = Orientation.Horizontal;

            ledOut = new System.Windows.Shapes.Ellipse();
            ledOut.Width = 7;
            ledOut.Height = 7;
            ledOut.Margin = new Thickness(0, 0, 5, 0);
            ledOut.VerticalAlignment = VerticalAlignment.Center;
            sp.Children.Add(ledOut);

            TextBlock tb = new TextBlock();
            tb.Text = label;
            tb.FontFamily = new System.Windows.Media.FontFamily("Segoe UI Bold");
            tb.FontSize = 9.5;
            tb.Foreground = BrushFromHex("#DDE4EE");
            sp.Children.Add(tb);

            b.Child = sp;
            return b;
        }

        private static void SetLed(System.Windows.Shapes.Ellipse led, int state)
        {
            if (led == null) return;
            if (state == 1) led.Fill = BrushFromHex("#69F0AE");      // Green
            else if (state == 2) led.Fill = BrushFromHex("#FFD54F"); // Amber
            else led.Fill = BrushFromHex("#FF5252");                 // Red
        }

        private static Border MakeGlassCard()
        {
            Border b = new Border();
            b.CornerRadius = new CornerRadius(10);
            b.Background = BrushFromHex("#14192434");
            b.BorderBrush = BrushFromHex("#24FFFFFF");
            b.BorderThickness = new Thickness(1);
            b.Padding = new Thickness(14, 11, 14, 12);
            return b;
        }

        private static TextBlock MakeSectionHeader(string text)
        {
            TextBlock tb = new TextBlock();
            tb.Text = text;
            tb.FontFamily = new System.Windows.Media.FontFamily("Segoe UI Bold");
            tb.FontSize = 10.5;
            tb.Foreground = BrushFromHex("#F5A623");
            return tb;
        }

        private static TextBlock MakeSubLabel(string text)
        {
            TextBlock tb = new TextBlock();
            tb.Text = text;
            tb.FontFamily = new System.Windows.Media.FontFamily("Segoe UI Semibold");
            tb.FontSize = 11.5;
            tb.Foreground = BrushFromHex("#D6DFEC");
            tb.Margin = new Thickness(0, 4, 0, 0);
            return tb;
        }

        private Border MakeKeycapBadge(string keyText, string actionText)
        {
            Border b = new Border();
            b.CornerRadius = new CornerRadius(6);
            b.Background = BrushFromHex("#22FFFFFF");
            b.BorderBrush = BrushFromHex("#2EFFFFFF");
            b.BorderThickness = new Thickness(1);
            b.Padding = new Thickness(7, 4, 9, 4);
            b.Margin = new Thickness(0, 0, 6, 6);

            StackPanel sp = new StackPanel();
            sp.Orientation = Orientation.Horizontal;

            Border cap = new Border();
            cap.CornerRadius = new CornerRadius(4);
            cap.Background = BrushFromHex("#FF1E2430");
            cap.BorderBrush = BrushFromHex("#66F5A623");
            cap.BorderThickness = new Thickness(1);
            cap.Padding = new Thickness(5, 1, 5, 1);
            cap.Margin = new Thickness(0, 0, 6, 0);
            TextBlock kt = new TextBlock();
            kt.Text = keyText;
            kt.FontFamily = new System.Windows.Media.FontFamily("Consolas, Segoe UI Bold");
            kt.FontSize = 10;
            kt.Foreground = BrushFromHex("#FFD54F");
            cap.Child = kt;
            sp.Children.Add(cap);

            TextBlock at = new TextBlock();
            at.Text = actionText;
            at.FontFamily = new System.Windows.Media.FontFamily("Segoe UI");
            at.FontSize = 10.5;
            at.Foreground = BrushFromHex("#DCE4F0");
            at.VerticalAlignment = VerticalAlignment.Center;
            sp.Children.Add(at);

            b.Child = sp;
            return b;
        }

        private Button MakePillButton(string text, Action onClick)
        {
            Button b = new Button();
            b.Content = text;
            b.Style = (Style)_styles["PillButtonStyle"];
            b.Margin = new Thickness(0, 0, 6, 6);
            b.Click += (s, e) => { onClick(); };
            return b;
        }

        private static void SetActivePills(Button[] pills, int activeIdx)
        {
            for (int i = 0; i < pills.Length; ++i)
            {
                if (pills[i] != null)
                {
                    pills[i].Tag = (i == activeIdx) ? "Active" : "";
                }
            }
        }

        private ScrollViewer CreateStyledScroll()
        {
            ScrollViewer sv = new ScrollViewer();
            sv.VerticalScrollBarVisibility = ScrollBarVisibility.Auto;
            sv.HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled;
            sv.Style = (Style)_styles["DarkScrollViewerStyle"];
            return sv;
        }

        private static SolidColorBrush BrushFromHex(string hex)
        {
            return new SolidColorBrush(ColorFromHex(hex));
        }

        private static System.Windows.Media.Color ColorFromHex(string hex)
        {
            return (System.Windows.Media.Color)System.Windows.Media.ColorConverter.ConvertFromString(hex);
        }

        private void EnsureStyles()
        {
            if (_styles != null) return;
            string xaml =
                "<ResourceDictionary xmlns='http://schemas.microsoft.com/winfx/2006/xaml/presentation' " +
                "xmlns:x='http://schemas.microsoft.com/winfx/2006/xaml'>" +

                "<Style x:Key='GoldPrimaryButton' TargetType='Button'>" +
                "  <Setter Property='Foreground' Value='#111318'/>" +
                "  <Setter Property='FontFamily' Value='Segoe UI Bold'/>" +
                "  <Setter Property='FontSize' Value='12.5'/>" +
                "  <Setter Property='Cursor' Value='Hand'/>" +
                "  <Setter Property='Template'>" +
                "    <Setter.Value><ControlTemplate TargetType='Button'>" +
                "      <Border x:Name='bg' CornerRadius='8' BorderThickness='1' BorderBrush='#AAFFE082'>" +
                "        <Border.Background><LinearGradientBrush StartPoint='0,0' EndPoint='0,1'>" +
                "          <GradientStop Color='#FFD54F' Offset='0'/><GradientStop Color='#F5A623' Offset='0.55'/><GradientStop Color='#E65100' Offset='1'/>" +
                "        </LinearGradientBrush></Border.Background>" +
                "        <ContentPresenter HorizontalAlignment='Center' VerticalAlignment='Center' Margin='8,0'/>" +
                "      </Border>" +
                "      <ControlTemplate.Triggers>" +
                "        <Trigger Property='IsEnabled' Value='False'><Setter TargetName='bg' Property='Opacity' Value='0.45'/></Trigger>" +
                "        <Trigger Property='IsMouseOver' Value='True'><Setter TargetName='bg' Property='Opacity' Value='0.92'/><Setter TargetName='bg' Property='BorderBrush' Value='#FFFFFFFF'/></Trigger>" +
                "        <Trigger Property='IsPressed' Value='True'><Setter TargetName='bg' Property='Opacity' Value='0.78'/></Trigger>" +
                "      </ControlTemplate.Triggers>" +
                "    </ControlTemplate></Setter.Value>" +
                "  </Setter>" +
                "</Style>" +

                "<Style x:Key='GlassSecondaryButton' TargetType='Button'>" +
                "  <Setter Property='Foreground' Value='#F0F4FA'/>" +
                "  <Setter Property='FontFamily' Value='Segoe UI Semibold'/>" +
                "  <Setter Property='FontSize' Value='11'/>" +
                "  <Setter Property='Cursor' Value='Hand'/>" +
                "  <Setter Property='Template'>" +
                "    <Setter.Value><ControlTemplate TargetType='Button'>" +
                "      <Border x:Name='bg' CornerRadius='8' Background='#22FFFFFF' BorderThickness='1' BorderBrush='#44FFFFFF' Padding='{TemplateBinding Padding}'>" +
                "        <ContentPresenter HorizontalAlignment='Center' VerticalAlignment='Center'/>" +
                "      </Border>" +
                "      <ControlTemplate.Triggers>" +
                "        <Trigger Property='IsEnabled' Value='False'><Setter TargetName='bg' Property='Opacity' Value='0.4'/></Trigger>" +
                "        <Trigger Property='IsMouseOver' Value='True'><Setter TargetName='bg' Property='Background' Value='#33F5A623'/><Setter TargetName='bg' Property='BorderBrush' Value='#CCF5A623'/></Trigger>" +
                "        <Trigger Property='IsPressed' Value='True'><Setter TargetName='bg' Property='Background' Value='#44F5A623'/></Trigger>" +
                "      </ControlTemplate.Triggers>" +
                "    </ControlTemplate></Setter.Value>" +
                "  </Setter>" +
                "</Style>" +

                "<Style x:Key='DangerGlassButton' TargetType='Button'>" +
                "  <Setter Property='Foreground' Value='#FFCDD2'/>" +
                "  <Setter Property='FontFamily' Value='Segoe UI Bold'/>" +
                "  <Setter Property='FontSize' Value='12'/>" +
                "  <Setter Property='Cursor' Value='Hand'/>" +
                "  <Setter Property='Template'>" +
                "    <Setter.Value><ControlTemplate TargetType='Button'>" +
                "      <Border x:Name='bg' CornerRadius='8' Background='#48E53935' BorderThickness='1' BorderBrush='#AAE53935'>" +
                "        <ContentPresenter HorizontalAlignment='Center' VerticalAlignment='Center' Margin='8,0'/>" +
                "      </Border>" +
                "      <ControlTemplate.Triggers>" +
                "        <Trigger Property='IsMouseOver' Value='True'><Setter TargetName='bg' Property='Background' Value='#77E53935'/><Setter TargetName='bg' Property='BorderBrush' Value='#FFFFFFFF'/></Trigger>" +
                "        <Trigger Property='IsPressed' Value='True'><Setter TargetName='bg' Property='Background' Value='#99E53935'/></Trigger>" +
                "      </ControlTemplate.Triggers>" +
                "    </ControlTemplate></Setter.Value>" +
                "  </Setter>" +
                "</Style>" +

                "<Style x:Key='TabButtonStyle' TargetType='Button'>" +
                "  <Setter Property='Foreground' Value='#A8B4C4'/>" +
                "  <Setter Property='FontFamily' Value='Segoe UI Bold'/>" +
                "  <Setter Property='FontSize' Value='11'/>" +
                "  <Setter Property='Cursor' Value='Hand'/>" +
                "  <Setter Property='Template'>" +
                "    <Setter.Value><ControlTemplate TargetType='Button'>" +
                "      <Border x:Name='bg' CornerRadius='6' Background='Transparent' Padding='{TemplateBinding Padding}'>" +
                "        <ContentPresenter HorizontalAlignment='Center' VerticalAlignment='Center'/>" +
                "      </Border>" +
                "      <ControlTemplate.Triggers>" +
                "        <Trigger Property='Tag' Value='Active'>" +
                "          <Setter TargetName='bg' Property='Background' Value='#FFF5A623'/>" +
                "          <Setter Property='Foreground' Value='#111318'/>" +
                "        </Trigger>" +
                "        <MultiTrigger>" +
                "          <MultiTrigger.Conditions>" +
                "            <Condition Property='IsMouseOver' Value='True'/>" +
                "            <Condition Property='Tag' Value=''/>" +
                "          </MultiTrigger.Conditions>" +
                "          <Setter TargetName='bg' Property='Background' Value='#22FFFFFF'/>" +
                "          <Setter Property='Foreground' Value='#FFFFFFFF'/>" +
                "        </MultiTrigger>" +
                "      </ControlTemplate.Triggers>" +
                "    </ControlTemplate></Setter.Value>" +
                "  </Setter>" +
                "</Style>" +

                "<Style x:Key='PillButtonStyle' TargetType='Button'>" +
                "  <Setter Property='Foreground' Value='#C8D3E2'/>" +
                "  <Setter Property='FontFamily' Value='Segoe UI Semibold'/>" +
                "  <Setter Property='FontSize' Value='10.5'/>" +
                "  <Setter Property='Cursor' Value='Hand'/>" +
                "  <Setter Property='Template'>" +
                "    <Setter.Value><ControlTemplate TargetType='Button'>" +
                "      <Border x:Name='bg' CornerRadius='6' Background='#18FFFFFF' BorderThickness='1' BorderBrush='#2CFFFFFF' Padding='10,5'>" +
                "        <ContentPresenter HorizontalAlignment='Center' VerticalAlignment='Center'/>" +
                "      </Border>" +
                "      <ControlTemplate.Triggers>" +
                "        <Trigger Property='Tag' Value='Active'>" +
                "          <Setter TargetName='bg' Property='Background' Value='#38F5A623'/>" +
                "          <Setter TargetName='bg' Property='BorderBrush' Value='#FFF5A623'/>" +
                "          <Setter Property='Foreground' Value='#FFFFE082'/>" +
                "        </Trigger>" +
                "        <MultiTrigger>" +
                "          <MultiTrigger.Conditions>" +
                "            <Condition Property='IsMouseOver' Value='True'/>" +
                "            <Condition Property='Tag' Value=''/>" +
                "          </MultiTrigger.Conditions>" +
                "          <Setter TargetName='bg' Property='Background' Value='#26FFFFFF'/>" +
                "        </MultiTrigger>" +
                "      </ControlTemplate.Triggers>" +
                "    </ControlTemplate></Setter.Value>" +
                "  </Setter>" +
                "</Style>" +

                "<Style x:Key='ChromeWinButtonStyle' TargetType='Button'>" +
                "  <Setter Property='Foreground' Value='#B8C4D4'/>" +
                "  <Setter Property='FontFamily' Value='Segoe UI Bold'/>" +
                "  <Setter Property='FontSize' Value='12'/>" +
                "  <Setter Property='Cursor' Value='Hand'/>" +
                "  <Setter Property='Template'>" +
                "    <Setter.Value><ControlTemplate TargetType='Button'>" +
                "      <Border x:Name='bg' CornerRadius='6' Background='#16FFFFFF'><ContentPresenter HorizontalAlignment='Center' VerticalAlignment='Center'/></Border>" +
                "      <ControlTemplate.Triggers><Trigger Property='IsMouseOver' Value='True'><Setter TargetName='bg' Property='Background' Value='#33FFFFFF'/><Setter Property='Foreground' Value='#FFFFFFFF'/></Trigger></ControlTemplate.Triggers>" +
                "    </ControlTemplate></Setter.Value>" +
                "  </Setter>" +
                "</Style>" +

                "<Style x:Key='ChromeCloseButtonStyle' TargetType='Button'>" +
                "  <Setter Property='Foreground' Value='#B8C4D4'/>" +
                "  <Setter Property='FontFamily' Value='Segoe UI Bold'/>" +
                "  <Setter Property='FontSize' Value='12'/>" +
                "  <Setter Property='Cursor' Value='Hand'/>" +
                "  <Setter Property='Template'>" +
                "    <Setter.Value><ControlTemplate TargetType='Button'>" +
                "      <Border x:Name='bg' CornerRadius='6' Background='#16FFFFFF'><ContentPresenter HorizontalAlignment='Center' VerticalAlignment='Center'/></Border>" +
                "      <ControlTemplate.Triggers><Trigger Property='IsMouseOver' Value='True'><Setter TargetName='bg' Property='Background' Value='#CCE53935'/><Setter Property='Foreground' Value='#FFFFFFFF'/></Trigger></ControlTemplate.Triggers>" +
                "    </ControlTemplate></Setter.Value>" +
                "  </Setter>" +
                "</Style>" +

                "<Style x:Key='SlimScrollBarThumb' TargetType='Thumb'>" +
                "  <Setter Property='Template'><Setter.Value><ControlTemplate TargetType='Thumb'>" +
                "    <Border CornerRadius='3' Background='#44F5A623' Margin='1'/>" +
                "  </ControlTemplate></Setter.Value></Setter>" +
                "</Style>" +
                "<Style x:Key='SlimScrollBar' TargetType='ScrollBar'>" +
                "  <Setter Property='Width' Value='6'/><Setter Property='MinWidth' Value='6'/>" +
                "  <Setter Property='Template'><Setter.Value><ControlTemplate TargetType='ScrollBar'>" +
                "    <Track x:Name='PART_Track' IsDirectionReversed='True'>" +
                "      <Track.DecreaseRepeatButton><RepeatButton Opacity='0' IsHitTestVisible='False'/></Track.DecreaseRepeatButton>" +
                "      <Track.Thumb><Thumb Style='{StaticResource SlimScrollBarThumb}'/></Track.Thumb>" +
                "      <Track.IncreaseRepeatButton><RepeatButton Opacity='0' IsHitTestVisible='False'/></Track.IncreaseRepeatButton>" +
                "    </Track>" +
                "  </ControlTemplate></Setter.Value></Setter>" +
                "</Style>" +
                "<Style x:Key='DarkScrollViewerStyle' TargetType='ScrollViewer'>" +
                "  <Setter Property='Template'><Setter.Value><ControlTemplate TargetType='ScrollViewer'>" +
                "    <Grid>" +
                "      <ScrollContentPresenter Margin='0,0,8,0'/>" +
                "      <ScrollBar x:Name='PART_VerticalScrollBar' HorizontalAlignment='Right' Style='{StaticResource SlimScrollBar}' " +
                "                 Maximum='{TemplateBinding ScrollableHeight}' ViewportSize='{TemplateBinding ViewportHeight}' " +
                "                 Value='{TemplateBinding VerticalOffset}' Visibility='{TemplateBinding ComputedVerticalScrollBarVisibility}'/>" +
                "    </Grid>" +
                "  </ControlTemplate></Setter.Value></Setter>" +
                "</Style>" +

                "</ResourceDictionary>";

            _styles = (ResourceDictionary)XamlReader.Parse(xaml);
        }
    }

    public static class Program
    {
        [STAThread]
        public static int Main(string[] args)
        {
            bool autoLaunch = false;
            int overrideFlight = -1;
            int overrideDisplay = -1;
            int overrideHttp = -1;
            int overrideWs = -1;
            bool bombFlag = false;
            bool liftoffFlag = false;

            for (int i = 0; i < args.Length; i++)
            {
                string a = args[i];
                string low = a.ToLowerInvariant();
                if (low == "--check" || low == "--version" || low == "-check")
                {
                    Console.WriteLine("GTA5_FPV_SETUP_OK version=" + PathHelper.APP_VERSION);
                    return 0;
                }
                if (low == "--selftest")
                {
                    return RunSelftest();
                }
                if (low == "--render-preview" && i + 1 < args.Length)
                {
                    return RunRenderPreview(args[i + 1]);
                }
                if (low == "--auto-launch" || low == "-autolaunch") autoLaunch = true;
                else if (low == "--bomb" || low == "-bomb") bombFlag = true;
                else if (low == "--liftoff" || low == "-liftoff") liftoffFlag = true;
                else if (low == "-engine" && i + 1 < args.Length)
                {
                    if (args[++i].ToLowerInvariant() == "liftoff") liftoffFlag = true;
                }
                else if ((low == "-httpport" || low == "--http-port") && i + 1 < args.Length)
                {
                    int p;
                    if (int.TryParse(args[++i], out p)) overrideHttp = p;
                }
                else if ((low == "-wsport" || low == "--ws-port") && i + 1 < args.Length)
                {
                    int p;
                    if (int.TryParse(args[++i], out p)) overrideWs = p;
                }
                else if (low == "--pc-only" || low == "-pconly") overrideDisplay = 2;
                else if (low == "--mode2d" || low == "-mode2d") overrideDisplay = 1;
            }

            if (bombFlag) overrideFlight = 2;
            else if (liftoffFlag) overrideFlight = 1;

            Application app = new Application();
            Window win = new Window();
            win.Title = "Lester's Revenge \u2014 GTA V FPV Simulator";
            win.Width = 1160;
            win.Height = 700;
            win.WindowStyle = WindowStyle.None;
            win.AllowsTransparency = true;
            win.Background = System.Windows.Media.Brushes.Transparent;
            win.ResizeMode = ResizeMode.CanMinimize;
            win.WindowStartupLocation = WindowStartupLocation.CenterScreen;
            try
            {
                Icon ico = System.Drawing.Icon.ExtractAssociatedIcon(PathHelper.GetExePath());
                if (ico != null)
                {
                    win.Icon = Imaging.CreateBitmapSourceFromHIcon(ico.Handle, Int32Rect.Empty, BitmapSizeOptions.FromEmptyOptions());
                }
            }
            catch { }

            MainLauncherController ctrl = new MainLauncherController(overrideFlight, overrideDisplay, overrideHttp, overrideWs);
            win.Content = ctrl.BuildRootVisual(win, autoLaunch);
            app.Run(win);
            return 0;
        }

        private static int RunSelftest()
        {
            string root = PathHelper.GetInstallRoot();
            BitmapImage hero = PathHelper.LoadHeroBitmap(root);
            if (hero == null || hero.PixelWidth < 512 || hero.PixelHeight < 256)
            {
                Console.Error.WriteLine("[SELFTEST FAIL] Embedded lester_hero.jpg missing or invalid.");
                return 1;
            }

            AppConfig cfg = new AppConfig();
            cfg.FlightMode = 2;
            cfg.DisplayOutput = 0;
            cfg.PreferredHttpPort = 8775;
            cfg.PreferredWsPort = 8776;
            JavaScriptSerializer js = new JavaScriptSerializer();
            string serialized = js.Serialize(cfg);
            AppConfig rt = js.Deserialize<AppConfig>(serialized);
            if (rt == null || rt.FlightMode != 2 || rt.PreferredHttpPort != 8775 || rt.PreferredWsPort != 8776)
            {
                Console.Error.WriteLine("[SELFTEST FAIL] AppConfig serialization roundtrip mismatch.");
                return 1;
            }

            Console.WriteLine("GTA5_FPV_SETUP_OK version=" + PathHelper.APP_VERSION);
            return 0;
        }

        private static int RunRenderPreview(string outDir)
        {
            Directory.CreateDirectory(outDir);
            MainLauncherController ctrl = new MainLauncherController(2, 0, 8775, 8776);
            FrameworkElement root = ctrl.BuildRootVisual(null, false);
            System.Windows.Size sz = new System.Windows.Size(1160, 700);

            string[] names = new string[] { "preview_play.png", "preview_flight.png", "preview_log.png" };
            for (int t = 0; t < 3; ++t)
            {
                ctrl.SelectTab(t);
                root.Measure(sz);
                root.Arrange(new Rect(sz));
                root.UpdateLayout();

                RenderTargetBitmap rtb = new RenderTargetBitmap(1160, 700, 96, 96, PixelFormats.Pbgra32);
                rtb.Render(root);

                PngBitmapEncoder enc = new PngBitmapEncoder();
                enc.Frames.Add(BitmapFrame.Create(rtb));
                string dest = Path.Combine(outDir, names[t]);
                using (FileStream fs = new FileStream(dest, FileMode.Create, FileAccess.Write))
                {
                    enc.Save(fs);
                }
            }
            Console.WriteLine("PREVIEW_RENDER_OK");
            return 0;
        }
    }
}
