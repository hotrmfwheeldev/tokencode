// tokencode screen helper: sees and controls the Windows desktop for tokencode. Talks JSON lines on stdin/stdout.
// Compiled on the user's machine by the C# compiler that ships with Windows, so keep to C# 5 and ASCII.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;

static class Native {
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx, dy; public uint data, flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort vk, scan; public uint flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Explicit)] public struct UNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public UNION u; }
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint n, INPUT[] inputs, int size);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc p, IntPtr l);
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint flag);
  [DllImport("user32.dll")] public static extern IntPtr GetShellWindow();
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int i);
  [DllImport("user32.dll", EntryPoint = "GetWindowLongW")] public static extern int GetWindowLong(IntPtr h, int i);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern short VkKeyScan(char c);
  [DllImport("user32.dll")] public static extern uint MapVirtualKey(uint code, uint type);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool on);
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr c);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr c);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("winmm.dll")] public static extern uint timeBeginPeriod(uint ms);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int a, out RECT r, int size);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int a, out int v, int size);
}

static class Program {
  const string OwnTitle = "tokencode control"; // title of tokencode's own page: never touched, or it could press Allow
  static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };
  /** A control keeps its number for as long as it exists, so the model can use one it saw before. */
  static readonly Dictionary<int, AutomationElement> Found = new Dictionary<int, AutomationElement>();
  static readonly Dictionary<string, int> Numbers = new Dictionary<string, int>();
  static int last = 0;
  static IntPtr target = IntPtr.Zero;
  static Rectangle view = Rectangle.Empty;
  static Native.POINT mark;

  class Problem : Exception { public Problem(string m) : base(m) { } }

  static volatile bool Closing;
  static readonly System.Collections.Concurrent.BlockingCollection<string> Lines = new System.Collections.Concurrent.BlockingCollection<string>();
  /** Waits, unless the user stops it or takes the mouse. */
  static void Rest(int ms) {
    for (Stopwatch t = Stopwatch.StartNew(); t.ElapsedMilliseconds < ms && !Closing; Thread.Sleep((int)Math.Max(1, Math.Min(20, ms - t.ElapsedMilliseconds)))) if (ms > 100) CheckUser();
  }
  [STAThread]
  static void Main() {
    // Without this, Windows reports scaled coordinates and clicks miss on high-DPI screens.
    try { if (!Native.SetProcessDpiAwarenessContext(new IntPtr(-4))) Native.SetProcessDPIAware(); }
    catch (EntryPointNotFoundException) { Native.SetProcessDPIAware(); }
    UTF8Encoding utf8 = new UTF8Encoding(false);
    StreamReader input = new StreamReader(Console.OpenStandardInput(), utf8);
    StreamWriter output = new StreamWriter(Console.OpenStandardOutput(), utf8) { AutoFlush = true, NewLine = "\n" };
    Native.GetCursorPos(out mark);
    try { Native.timeBeginPeriod(1); } catch (Exception) { } // or a pause of 1 ms takes up to 16
    // Read on a thread of its own, so that a key that is being held is let go as soon as the user presses Stop.
    Thread reader = new Thread(delegate() { string l; while ((l = input.ReadLine()) != null) Lines.Add(l); Closing = true; Lines.CompleteAdding(); });
    reader.IsBackground = true; reader.Start();
    foreach (string line in Lines.GetConsumingEnumerable()) {
      if (Closing) break;
      if (line.Trim() == "") continue;
      Dictionary<string, object> reply = new Dictionary<string, object>();
      try {
        Dictionary<string, object> q = Json.Deserialize<Dictionary<string, object>>(line);
        reply["n"] = q["n"];
        Handle(q, reply);
        reply["ok"] = true;
      } catch (Exception e) {
        reply["ok"] = false;
        reply["error"] = e is Problem ? e.Message : e.GetType().Name + ": " + e.Message;
      }
      output.WriteLine(Json.Serialize(reply));
    }
  }

  static string Str(Dictionary<string, object> q, string k) { object v; return q.TryGetValue(k, out v) && v != null ? Convert.ToString(v, System.Globalization.CultureInfo.InvariantCulture) : ""; }
  static bool Has(Dictionary<string, object> q, string k) { object v; return q.TryGetValue(k, out v) && v != null; }
  static double Num(Dictionary<string, object> q, string k, double d) { object v; return q.TryGetValue(k, out v) && v != null ? Convert.ToDouble(v, System.Globalization.CultureInfo.InvariantCulture) : d; }

  static void Handle(Dictionary<string, object> q, Dictionary<string, object> r) {
    string op = Str(q, "op");
    switch (op) {
      case "begin": Activate(Target()); Mark(); return;
      case "look": Look(q, r); return;
      case "resolve": CheckUser(); Resolve(q, r); return;
      case "open": CheckUser(); if (Str(q, "url") != "") Visit(Str(q, "url"), Str(q, "app"), r); else Open(Str(q, "app"), r); Mark(); return;
      case "prime": foreach (IntPtr w in Windows()) if (IsBrowser(w)) Prime(w); return;
      case "find": CheckUser(); r["found"] = Find(Str(q, "name"), Str(q, "field") == "True", r); return;
      case "focus": {
        CheckUser();
        IntPtr h = Match(Str(q, "window"));
        if (h == IntPtr.Zero) throw new Problem("no open window matches \"" + Str(q, "window") + "\"");
        Activate(h); Mark(); return;
      }
    }
    CheckUser();
    Activate(Target());
    switch (op) {
      case "click": {
        Point p = At(q, "x", "y"); Own(p);
        List<ushort> mods = Mods(Str(q, "mods"));
        Native.SetCursorPos(p.X, p.Y); Thread.Sleep(15); Mark();
        foreach (ushort m in mods) Key(m, false);
        try {
          uint down = 0x2, up = 0x4;
          if (Str(q, "button") == "right") { down = 0x8; up = 0x10; }
          if (Str(q, "button") == "middle") { down = 0x20; up = 0x40; }
          for (int i = 0; i < Math.Max(1, Math.Min(200, (int)Num(q, "count", 1))) && !Closing; i++) { CheckUser(); Mouse(down, 0); Mouse(up, 0); Thread.Sleep(20); }
        } finally { mods.Reverse(); foreach (ushort m in mods) Key(m, true); }
        break;
      }
      case "move": { Point p = At(q, "x", "y"); Native.SetCursorPos(p.X, p.Y); break; }
      case "drag": {
        Point a = At(q, "x", "y"), b = At(new Dictionary<string, object> { { "x", q["to_x"] }, { "y", q["to_y"] } }, "x", "y");
        Own(a); Own(b);
        Native.SetCursorPos(a.X, a.Y); Thread.Sleep(30); Mouse(0x2, 0);
        try {
          for (int i = 1; i <= 12; i++) { Native.SetCursorPos(a.X + (b.X - a.X) * i / 12, a.Y + (b.Y - a.Y) * i / 12); Thread.Sleep(12); }
          Thread.Sleep(40);
        } finally { Mouse(0x4, 0); }
        break;
      }
      case "scroll": {
        if (Has(q, "x") || Has(q, "id")) { Point p = At(q, "x", "y"); Own(p); Native.SetCursorPos(p.X, p.Y); Thread.Sleep(15); }
        Mouse(Str(q, "axis") == "x" ? 0x1000u : 0x800u, (int)(Num(q, "amount", -3) * 120)); break;
      }
      case "type": Write(Str(q, "text")); break;
      case "key": for (int i = 0; i < Math.Max(1, Math.Min(200, (int)Num(q, "times", 1))) && !Closing; i++) { Chord(Str(q, "keys"), (int)Math.Max(10, Math.Min(10000, Num(q, "hold", 10)))); Thread.Sleep(12); } break;
      default: throw new Problem("unknown action " + op);
    }
    Mark();
  }

  // ---- the user always wins: moving the mouse stops the current batch
  static void Mark() { Native.GetCursorPos(out mark); }
  static void CheckUser() {
    Native.POINT p; Native.GetCursorPos(out p);
    if (Math.Abs(p.X - mark.X) + Math.Abs(p.Y - mark.Y) > 60) throw new Problem("USER_TOOK_OVER");
  }

  // ---- windows
  static string Title(IntPtr h) { StringBuilder s = new StringBuilder(512); Native.GetWindowText(h, s, 512); return s.ToString(); }
  static string App(IntPtr h) {
    uint pid; Native.GetWindowThreadProcessId(h, out pid);
    try { return Process.GetProcessById((int)pid).ProcessName; } catch { return "?"; }
  }
  static bool IsOwn(IntPtr h) { return Title(h).StartsWith(OwnTitle, StringComparison.OrdinalIgnoreCase); }
  static void Own(Point p) {
    Native.POINT q; q.X = p.X; q.Y = p.Y;
    if (IsOwn(Native.GetAncestor(Native.WindowFromPoint(q), 2))) throw new Problem("that point is on tokencode's own window, which cannot be controlled");
  }
  static bool Usable(IntPtr h) {
    if (h == IntPtr.Zero || !Native.IsWindow(h) || !Native.IsWindowVisible(h) || Title(h) == "" || IsOwn(h)) return false;
    int cloaked = 0;
    try { Native.DwmGetWindowAttribute(h, 14, out cloaked, 4); } catch (Exception) { }
    return cloaked == 0;
  }
  static List<IntPtr> Windows() {
    List<IntPtr> all = new List<IntPtr>();
    IntPtr shell = Native.GetShellWindow();
    Native.EnumWindows(delegate(IntPtr h, IntPtr l) {
      if (h != shell && Usable(h) && (Native.GetWindowLong(h, -20) & 0x80) == 0) all.Add(h);
      return true;
    }, IntPtr.Zero);
    return all;
  }
  static IntPtr Target() {
    IntPtr f = Native.GetForegroundWindow();
    if (f != IntPtr.Zero && !IsOwn(f)) return target = f; // untitled popups and menus included
    if (Usable(target)) return target;
    foreach (IntPtr h in Windows()) if (!Native.IsIconic(h)) return target = h;
    return target = Native.GetShellWindow();
  }
  /** The window of the same program behind an untitled popup. Firefox puts an empty one in front now and then. */
  static IntPtr Behind(IntPtr h) {
    uint pid, own; if (h == IntPtr.Zero || Title(h) != "") return IntPtr.Zero;
    Native.GetWindowThreadProcessId(h, out pid);
    foreach (IntPtr w in Windows()) if (w != h && Title(w) != "" && !IsOwn(w) && !Native.IsIconic(w)) { Native.GetWindowThreadProcessId(w, out own); if (own == pid) return w; }
    return IntPtr.Zero;
  }
  static IntPtr Match(string words) {
    string w = words.Trim().ToLowerInvariant();
    if (w == "") return IntPtr.Zero;
    List<IntPtr> all = Windows();
    foreach (IntPtr h in all) if (Title(h).ToLowerInvariant().Contains(w)) return h;
    foreach (IntPtr h in all) if (App(h).ToLowerInvariant().Replace(" ", "") == w.Replace(" ", "")) return h;
    return IntPtr.Zero;
  }
  /** Stricter than Match: a browser tab about Notepad is not Notepad. */
  static IntPtr Running(string app) {
    string w = app.Trim().ToLowerInvariant(), tight = w.Replace(" ", "");
    foreach (IntPtr h in Windows()) if (App(h).ToLowerInvariant().Replace(" ", "") == tight || Title(h).ToLowerInvariant() == w || Title(h).ToLowerInvariant().EndsWith("- " + w)) return h;
    return IntPtr.Zero;
  }
  static bool Front(IntPtr h) {
    IntPtr f = Native.GetForegroundWindow();
    if (f == h) return true;
    if (f == IntPtr.Zero || IsOwn(f)) return false;
    uint a, b; Native.GetWindowThreadProcessId(f, out a); Native.GetWindowThreadProcessId(h, out b);
    return a == b; // a dialog or menu of the same app
  }
  static void Activate(IntPtr h) {
    target = h;
    if (h == IntPtr.Zero || Front(h)) return;
    if (Native.IsIconic(h)) Native.ShowWindow(h, 9);
    for (int i = 0; i < 4 && !Front(h); i++) {
      if (i > 0) { Key(0xE8, false); Key(0xE8, true); } // Windows only lets the process with the last input change focus
      uint pid, other = Native.GetWindowThreadProcessId(Native.GetForegroundWindow(), out pid), me = Native.GetCurrentThreadId();
      bool joined = i > 1 && other != 0 && other != me && Native.AttachThreadInput(me, other, true);
      Native.BringWindowToTop(h); Native.SetForegroundWindow(h);
      if (joined) Native.AttachThreadInput(me, other, false);
      Thread.Sleep(60);
    }
    if (!Front(h)) throw new Problem("Windows would not bring \"" + Title(h) + "\" to the front");
  }

  static void Open(string app, Dictionary<string, object> r) {
    if (app.Trim() == "") throw new Problem("open needs an app name");
    IntPtr h = Running(app);
    if (h != IntPtr.Zero) { Activate(h); r["opened"] = Title(h); return; }
    // Everything in the Start menu, desktop and Store apps alike.
    dynamic shell = Activator.CreateInstance(ProgId("Shell.Application"));
    string best = null, bestPath = null;
    foreach (dynamic item in shell.NameSpace("shell:AppsFolder").Items()) {
      string name = (string)item.Name; bool all = true;
      foreach (string w in app.ToLowerInvariant().Split(new[] { ' ' }, StringSplitOptions.RemoveEmptyEntries)) if (!name.ToLowerInvariant().Contains(w)) all = false;
      if (all && !name.ToLowerInvariant().StartsWith("uninstall") && (best == null || name.Length < best.Length)) { best = name; bestPath = (string)item.Path; }
    }
    if (best == null) throw new Problem("no installed app matches \"" + app + "\"");
    HashSet<IntPtr> before = new HashSet<IntPtr>(Windows());
    Process.Start("explorer.exe", "\"shell:AppsFolder\\" + bestPath + "\"");
    r["opened"] = best;
    for (int i = 0; i < 250; i++) { // the first new window; big apps keep loading after it
      Thread.Sleep(60);
      foreach (IntPtr w in Windows()) if (!before.Contains(w)) { Thread.Sleep(100); if (Usable(w)) { Activate(w); if (IsBrowser(w)) Prime(w); Settle(Bounds(w), 2500, 200); return; } }
    }
    r["note"] = "started, but no window has appeared yet";
  }
  static readonly Dictionary<string, string> Browsers = new Dictionary<string, string> {
    {"firefox","firefox"},{"mozilla firefox","firefox"},{"chrome","chrome"},{"google chrome","chrome"},{"edge","msedge"},{"microsoft edge","msedge"},{"brave","brave"},{"brave browser","brave"},{"opera","opera"},{"vivaldi","vivaldi"} };
  /** A web address, in the browser that was named or the usual one. */
  static void Visit(string url, string app, Dictionary<string, object> r) {
    Uri u; if (url.IndexOf("://", StringComparison.Ordinal) < 0) url = "https://" + url.Trim();
    if (!Uri.TryCreate(url, UriKind.Absolute, out u) || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "") throw new Problem("url must be a web address");
    string exe; Browsers.TryGetValue(app.Trim().ToLowerInvariant(), out exe);
    if (app.Trim() != "" && exe == null) throw new Problem("\"" + app + "\" is not a browser tokencode knows; leave app out for the usual one");
    Dictionary<IntPtr, string> before = new Dictionary<IntPtr, string>(); foreach (IntPtr w in Windows()) before[w] = Title(w);
    try { if (exe == null) Process.Start(new ProcessStartInfo(u.AbsoluteUri) { UseShellExecute = true }); else Process.Start(new ProcessStartInfo(exe + ".exe", "\"" + u.AbsoluteUri + "\"") { UseShellExecute = true }); }
    catch (System.ComponentModel.Win32Exception) { throw new Problem(app + " is not installed"); }
    r["opened"] = u.AbsoluteUri;
    for (int i = 0; i < 250; i++) { // a new window, or one whose title changed
      Thread.Sleep(60); string t;
      foreach (IntPtr w in Windows()) if (IsBrowser(w) && (!before.TryGetValue(w, out t) || t != Title(w)) && (exe == null || App(w).ToLowerInvariant() == exe)) { Activate(w); Prime(w); Settle(Bounds(w), 2500, 200); return; }
    }
    r["note"] = "the browser was asked to open it, but no window has changed yet";
  }
  static Type ProgId(string id) { Type t = Type.GetTypeFromProgID(id); if (t == null) throw new Problem(id + " is not available"); return t; }

  // ---- seeing
  static Rectangle Bounds(IntPtr h) {
    Rectangle screen = new Rectangle(Native.GetSystemMetrics(76), Native.GetSystemMetrics(77), Native.GetSystemMetrics(78), Native.GetSystemMetrics(79));
    if (h == IntPtr.Zero || h == Native.GetShellWindow()) return screen;
    Native.RECT r = new Native.RECT(); bool got = false;
    try { got = Native.DwmGetWindowAttribute(h, 9, out r, 16) == 0 && r.R > r.L; } catch (Exception) { }
    if (!got) Native.GetWindowRect(h, out r);
    Rectangle w = Rectangle.Intersect(screen, Rectangle.FromLTRB(r.L, r.T, r.R, r.B));
    return w.Width < 40 || w.Height < 40 ? screen : w; // a tiny popup: show the desktop around it
  }
  static Bitmap Grab(Rectangle r, int w, int h) {
    using (Bitmap full = new Bitmap(r.Width, r.Height, PixelFormat.Format24bppRgb)) {
      using (Graphics g = Graphics.FromImage(full)) g.CopyFromScreen(r.X, r.Y, 0, 0, r.Size);
      Bitmap small = new Bitmap(w, h, PixelFormat.Format24bppRgb);
      using (Graphics g = Graphics.FromImage(small)) { g.InterpolationMode = InterpolationMode.HighQualityBilinear; g.DrawImage(full, 0, 0, w, h); }
      return small;
    }
  }
  static byte[] Tiny(Rectangle r) {
    using (Bitmap b = Grab(r, 96, 54)) {
      BitmapData d = b.LockBits(new Rectangle(0, 0, 96, 54), ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
      byte[] px = new byte[d.Stride * 54]; Marshal.Copy(d.Scan0, px, 0, px.Length); b.UnlockBits(d);
      return px;
    }
  }
  /** Wait until the picture stops changing instead of for a fixed time. */
  static void Settle(Rectangle r, int max, int quiet) {
    Stopwatch t = Stopwatch.StartNew(); byte[] last = null; long since = 0;
    while (t.ElapsedMilliseconds < max) {
      byte[] now = Tiny(r); int diff = last == null ? 99 : 0;
      if (last != null) for (int i = 0; i < now.Length; i++) if (Math.Abs(now[i] - last[i]) > 24) diff++;
      if (diff >= 30) since = t.ElapsedMilliseconds; else if (t.ElapsedMilliseconds - since >= quiet) return;
      last = now; Thread.Sleep(40);
    }
  }
  static void Look(Dictionary<string, object> q, Dictionary<string, object> r) {
    if (Str(q, "watch") == "True") CheckUser();
    bool whole = Str(q, "whole") == "True";
    IntPtr h = Target(); Activate(h);
    if (Has(q, "settle")) Settle(Bounds(h), (int)Num(q, "settle", 600), (int)Num(q, "quiet", 90));
    h = Target(); IntPtr behind = Behind(h);
    if (behind != IntPtr.Zero) { List<AutomationElement> some = Controls(h, true); if (some == null || some.Count == 0) { Activate(behind); h = behind; } }
    view = Bounds(whole ? IntPtr.Zero : h);
    r["title"] = Title(h); r["app"] = App(h);
    List<string> others = new List<string>();
    foreach (IntPtr w in Windows()) if (w != h && others.Count < 15) others.Add(Title(w));
    r["windows"] = others;
    r["elements"] = Elements(h, (int)Num(q, "max", 90), r);
    if (Str(q, "image") == "True" || (Str(q, "image") == "few" && (!r.ContainsKey("own") || (int)r["own"] < 4))) {
      // Qwen models point at the wrong place with less than 1024 tokens of 32 x 32 pixels, says llama.cpp.
      double k = Math.Min(2.0, Math.Sqrt(1120000.0 / ((double)view.Width * view.Height)));
      using (Bitmap b = Grab(view, Math.Max(1, (int)(view.Width * k)), Math.Max(1, (int)(view.Height * k))))
      using (MemoryStream m = new MemoryStream()) {
        ImageCodecInfo jpeg = null;
        foreach (ImageCodecInfo c in ImageCodecInfo.GetImageEncoders()) if (c.MimeType == "image/jpeg") jpeg = c;
        EncoderParameters p = new EncoderParameters(1); p.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 72L);
        b.Save(m, jpeg, p);
        r["image"] = Convert.ToBase64String(m.ToArray());
      }
    }
    Mark();
  }

  /** UI Automation can hang with the app it asks, so it runs on its own thread with a limit. */
  static T Limited<T>(Func<T> work, int ms, T fallback) {
    T result = fallback; bool done = false;
    Thread t = new Thread(delegate() { try { T v = work(); lock (Json) { result = v; done = true; } } catch (Exception) { } });
    t.IsBackground = true; t.SetApartmentState(ApartmentState.MTA); t.Start(); t.Join(ms);
    lock (Json) return done ? result : fallback;
  }
  static readonly string[] Useful = { "Button", "Edit", "MenuItem", "TabItem", "CheckBox", "RadioButton", "ComboBox", "ListItem", "TreeItem", "Hyperlink", "Slider", "Spinner", "SplitButton", "Document", "DataItem" };
  static string Kind(AutomationElement.AutomationElementInformation i) { return i.ControlType == null ? "" : i.ControlType.ProgrammaticName.Replace("ControlType.", ""); }
  static string Class(IntPtr h) { StringBuilder s = new StringBuilder(64); Native.GetClassName(h, s, 64); return s.ToString(); }
  static bool IsBrowser(IntPtr h) { string c = Class(h); return c == "MozillaWindowClass" || c.StartsWith("Chrome_WidgetWin_", StringComparison.Ordinal); }
  /** Browsers build the list of a page only once somebody asks, which took Firefox 6 seconds. So they are asked early, and nobody waits for it here. */
  static void Prime(IntPtr h) { Limited(delegate() { return Ask(new List<IntPtr> { h }, true).Count; }, 1, 0); }
  static List<AutomationElement> Ask(List<IntPtr> roots, bool visible) {
    List<AutomationElement> found = new List<AutomationElement>();
    CacheRequest c = new CacheRequest();
    foreach (AutomationProperty p in new[] { AutomationElement.NameProperty, AutomationElement.ControlTypeProperty, AutomationElement.BoundingRectangleProperty, AutomationElement.IsEnabledProperty, AutomationElement.IsPasswordProperty, AutomationElement.RuntimeIdProperty,
      AutomationElement.HasKeyboardFocusProperty, AutomationElement.IsOffscreenProperty, ValuePattern.ValueProperty, TogglePattern.ToggleStateProperty, SelectionItemPattern.IsSelectedProperty }) c.Add(p);
    Condition control = new PropertyCondition(AutomationElement.IsControlElementProperty, true), which = visible ? new AndCondition(new PropertyCondition(AutomationElement.IsOffscreenProperty, false), control) : control;
    using (c.Activate()) foreach (IntPtr w in roots) foreach (AutomationElement e in AutomationElement.FromHandle(w).FindAll(TreeScope.Descendants, which)) found.Add(e);
    return found;
  }
  static List<IntPtr> Roots(IntPtr h) {
    uint pid; Native.GetWindowThreadProcessId(h, out pid);
    List<IntPtr> roots = new List<IntPtr> { h };
    // Open menus and drop-downs are separate untitled windows.
    Native.EnumWindows(delegate(IntPtr w, IntPtr l) { uint p; Native.GetWindowThreadProcessId(w, out p); if (p == pid && w != h && roots.Count < 4 && Native.IsWindowVisible(w) && Title(w) == "") roots.Insert(0, w); return true; }, IntPtr.Zero);
    return roots;
  }
  static bool HasPage(List<AutomationElement> all) {
    foreach (AutomationElement e in all) if (Kind(e.Cached) == "Document" && (e.Cached.Name ?? "").Trim() != "") return true;
    return false;
  }
  static readonly HashSet<IntPtr> Ready = new HashSet<IntPtr>();
  /** The controls of a window. A browser is asked again until its page is among them. null: no answer in time. */
  static List<AutomationElement> Controls(IntPtr h, bool visible) {
    bool web = IsBrowser(h), fresh = web && !Ready.Contains(h); int most = fresh ? 9000 : web ? 2000 : 0;
    Stopwatch t = Stopwatch.StartNew();
    for (;;) {
      List<AutomationElement> all = Limited(delegate() { return Ask(Roots(h), visible); }, fresh ? 6000 : 2500, null);
      if (!web || (all != null && HasPage(all))) { if (web) Ready.Add(h); return all; }
      if (t.ElapsedMilliseconds > most) return all;
      Thread.Sleep(120);
    }
  }
  static string Text(AutomationElement.AutomationElementInformation i) { return System.Text.RegularExpressions.Regex.Replace(i.Name ?? "", "\\s+", " ").Trim(); }
  static int Number(AutomationElement e) {
    int n; string key = String.Join(".", Array.ConvertAll((int[])e.GetCachedPropertyValue(AutomationElement.RuntimeIdProperty), delegate(int x) { return x.ToString(); }));
    if (!Numbers.TryGetValue(key, out n)) Numbers[key] = n = ++last;
    Found[n] = e;
    return n;
  }
  static Rectangle Place(AutomationElement.AutomationElementInformation i) { System.Windows.Rect b = i.BoundingRectangle; return b.IsEmpty || b.Width < 2 || b.Height < 2 ? Rectangle.Empty : new Rectangle((int)b.X, (int)b.Y, (int)b.Width, (int)b.Height); }
  static List<object> Elements(IntPtr h, int max, Dictionary<string, object> r) {
    List<object> list = new List<object>();
    if (h == IntPtr.Zero) return list;
    if (Found.Count > 5000) { Found.Clear(); Numbers.Clear(); }
    List<AutomationElement> all = Controls(h, true);
    if (all == null) { r["note"] = "this app did not list its controls in time"; return list; }
    int own = 0;
    foreach (bool wanted in new[] { true, false }) foreach (AutomationElement e in all) {
      if (list.Count >= max) { r["more"] = true; break; }
      AutomationElement.AutomationElementInformation i = e.Cached;
      string kind = Kind(i), name = Text(i);
      bool useful = Array.IndexOf(Useful, kind) >= 0;
      if (useful != wanted || (!useful && kind != "Text") || (name == "" && kind != "Edit" && kind != "ComboBox" && kind != "Document")) continue;
      Rectangle at = Place(i);
      if (at.IsEmpty || !view.IntersectsWith(at)) continue;
      Dictionary<string, object> o = new Dictionary<string, object>();
      o["id"] = Number(e); o["kind"] = kind; o["name"] = name.Length > 90 ? name.Substring(0, 90) : name;
      if (!i.IsEnabled) o["disabled"] = true;
      if (i.HasKeyboardFocus) o["focused"] = true;
      if (i.IsPassword) o["password"] = true;
      else if (kind == "Edit" || kind == "ComboBox" || kind == "Spinner" || kind == "Slider") { string v = e.GetCachedPropertyValue(ValuePattern.ValueProperty, true) as string; if (!String.IsNullOrEmpty(v)) o["value"] = v.Length > 80 ? v.Substring(0, 80) : v; }
      object on = e.GetCachedPropertyValue(TogglePattern.ToggleStateProperty, true); if (on is ToggleState && (ToggleState)on == ToggleState.On) o["on"] = true;
      on = e.GetCachedPropertyValue(SelectionItemPattern.IsSelectedProperty, true); if (on is bool && (bool)on) o["on"] = true;
      if (useful && at.Top > view.Top + 40) own++;
      list.Add(o);
    }
    r["own"] = own; // those below the title bar
    return list;
  }
  /** The control with this name in the front window: 0 if there is none yet. What is further down a page is brought into view. */
  /** `field`: to type into, so a field comes before a button of the same name. Otherwise the button does. */
  static int Find(string name, bool field, Dictionary<string, object> r) {
    IntPtr h = Target(), b = Behind(h); int n = FindIn(h, name, field, r);
    if (n != 0 || b == IntPtr.Zero) { missed = null; return n; }
    if (missed == null || missedIn != h) { missed = Stopwatch.StartNew(); missedIn = h; }
    if (missed.ElapsedMilliseconds < 900) return 0; // a menu that is just opening closes when the window behind it is activated
    missed = null; return FindIn(b, name, field, r);
  }
  static Stopwatch missed; static IntPtr missedIn;
  static int FindIn(IntPtr h, string name, bool field, Dictionary<string, object> r) {
    string want = System.Text.RegularExpressions.Regex.Replace(name, "\\s+", " ").Trim().ToLowerInvariant();
    if (want == "") throw new Problem("needs the name of a control");
    string[] words = want.Split(' '); Activate(h); Rectangle limit = Bounds(h);
    foreach (bool visible in new[] { true, false }) {
      List<AutomationElement> all = Controls(h, visible), best = new List<AutomationElement>(); int rank = 99;
      if (all == null) continue;
      foreach (AutomationElement e in all) {
        AutomationElement.AutomationElementInformation i = e.Cached; string kind = Kind(i), n = Text(i).ToLowerInvariant();
        bool edit = kind == "Edit" || kind == "ComboBox" || kind == "Document", useful = Array.IndexOf(Useful, kind) >= 0 && (field || kind != "Document");
        if (n == "" || !i.IsEnabled || (!useful && kind != "Text") || (visible && !limit.IntersectsWith(Place(i)))) continue;
        int k = n == want ? 0 : n.StartsWith(want, StringComparison.Ordinal) ? 2 : n.Contains(want) ? 4 : words.Length > 1 && Array.TrueForAll(words, delegate(string w) { return n.Contains(w); }) ? 6 : 99;
        if (k == 99) continue;
        if (!useful || (edit && !field)) k++;
        if (field && !edit) k += 20;
        if (k < rank) { rank = k; best.Clear(); }
        if (k == rank) best.Add(e);
      }
      if (best.Count == 0) continue;
      // A link and the text in it, or a button listed twice, are one thing.
      List<AutomationElement> apart = new List<AutomationElement>();
      foreach (AutomationElement e in best) { bool same = false; foreach (AutomationElement o in apart) if (Place(o.Cached).IntersectsWith(Place(e.Cached))) same = true; if (!same) apart.Add(e); }
      if (apart.Count > 1) { // what is on the page comes before the address bar and the buttons of the browser
        Rectangle page = Rectangle.Empty; foreach (AutomationElement e in all) if (Kind(e.Cached) == "Document") { Rectangle a = Place(e.Cached); if ((long)a.Width * a.Height > (long)page.Width * page.Height) page = a; }
        List<AutomationElement> inside = apart.FindAll(delegate(AutomationElement e) { Rectangle a = Place(e.Cached); return page.Contains(a.X + a.Width / 2, a.Y + a.Height / 2); });
        if (inside.Count > 0) apart = inside;
      }
      if (apart.Count > 1) {
        List<string> say = new List<string>(); foreach (AutomationElement e in apart) if (say.Count < 8) say.Add("[" + Number(e) + "] " + Kind(e.Cached) + " \"" + Text(e.Cached) + "\"");
        throw new Problem(apart.Count + " controls match \"" + name + "\": " + String.Join(", ", say.ToArray()) + ". Use the id of the right one");
      }
      if (!visible) Limited(delegate() { object p; if (apart[0].TryGetCurrentPattern(ScrollItemPattern.Pattern, out p)) { ((ScrollItemPattern)p).ScrollIntoView(); Thread.Sleep(150); } return 0; }, 1500, 0);
      r["name"] = Text(apart[0].Cached); r["kind"] = Kind(apart[0].Cached);
      return Number(apart[0]);
    }
    return 0;
  }
  static Point At(Dictionary<string, object> q, string kx, string ky) {
    if (Has(q, "id")) {
      int n = (int)Num(q, "id", 0); AutomationElement e;
      if (!Found.TryGetValue(n, out e)) throw new Problem("there is no control " + n + "; look again");
      Rectangle now = Limited(delegate() { return e.Current.IsOffscreen ? Rectangle.Empty : Place(e.Current); }, 600, Rectangle.Empty);
      if (now.IsEmpty) now = Limited(delegate() { object p; if (!e.TryGetCurrentPattern(ScrollItemPattern.Pattern, out p)) return Rectangle.Empty; ((ScrollItemPattern)p).ScrollIntoView(); Thread.Sleep(200); return Place(e.Current); }, 1500, Rectangle.Empty);
      if (now.IsEmpty) throw new Problem("control " + n + " is gone; look again");
      Rectangle seen = Rectangle.Intersect(now, Bounds(Native.GetForegroundWindow())); if (seen.Width > 1 && seen.Height > 1) now = seen; // the middle of a long one may be outside
      return new Point(now.X + now.Width / 2, now.Y + now.Height / 2);
    }
    if (!Has(q, kx) || !Has(q, ky)) throw new Problem("needs id, or x and y");
    if (view.IsEmpty) view = Bounds(Target());
    double x = Num(q, kx, 0), y = Num(q, ky, 0);
    if (x < 0 || y < 0 || x > 1000 || y > 1000) throw new Problem("x and y go from 0 to 1000 across the last picture");
    return new Point(view.X + (int)((view.Width - 1) * x / 1000), view.Y + (int)((view.Height - 1) * y / 1000));
  }
  /** What an action would touch, so tokencode can decide whether to ask the user first. */
  static void Resolve(Dictionary<string, object> q, Dictionary<string, object> r) {
    IntPtr h = Target(); AutomationElement e;
    if (Has(q, "id") || Has(q, "x")) {
      Activate(h);
      Point p = At(q, "x", "y"); Native.POINT n; n.X = p.X; n.Y = p.Y;
      h = Native.GetAncestor(Native.WindowFromPoint(n), 2);
      e = Limited(delegate() { return AutomationElement.FromPoint(new System.Windows.Point(p.X, p.Y)); }, 600, null);
    } else { Activate(h); e = Limited(delegate() { return AutomationElement.FocusedElement; }, 600, null); }
    r["title"] = Title(h); r["app"] = App(h); r["own"] = IsOwn(h);
    string[] info = e == null ? null : Limited(delegate() { return new[] { e.Current.Name ?? "", Kind(e.Current), e.Current.IsPassword ? "1" : "" }; }, 600, null);
    if (info != null) { r["name"] = info[0].Length > 120 ? info[0].Substring(0, 120) : info[0]; r["kind"] = info[1]; r["password"] = info[2] == "1"; }
  }

  // ---- acting
  const string Blocked = "Windows blocked the input. The app may be running as administrator; tokencode would have to be too.";
  static void Send(Native.INPUT i) {
    if (Native.SendInput(1, new[] { i }, Marshal.SizeOf(typeof(Native.INPUT))) != 1) throw new Problem(Blocked);
  }
  static void Mouse(uint flags, int data) { Native.INPUT i = new Native.INPUT(); i.type = 0; i.u.mi.flags = flags; i.u.mi.data = unchecked((uint)data); Send(i); }
  static void Key(ushort vk, bool up) {
    Native.INPUT i = new Native.INPUT(); i.type = 1; i.u.ki.vk = vk; i.u.ki.scan = (ushort)Native.MapVirtualKey(vk, 0);
    bool ext = (vk >= 0x21 && vk <= 0x28) || vk == 0x2D || vk == 0x2E || vk == 0x5B || vk == 0x6F;
    i.u.ki.flags = (up ? 2u : 0u) | (ext ? 1u : 0u); Send(i);
  }
  /** Letters go in pieces: one at a time with a pause took 3 ms each, and all at once can overrun a program. */
  static void Write(string text) {
    List<Native.INPUT> keys = new List<Native.INPUT>();
    foreach (char c in text.Replace("\r\n", "\n")) {
      if (c == '\n' || c == '\t') { Flush(keys); Key((ushort)(c == '\n' ? 0x0D : 0x09), false); Key((ushort)(c == '\n' ? 0x0D : 0x09), true); Thread.Sleep(5); continue; }
      foreach (uint up in new uint[] { 0, 2 }) { Native.INPUT i = new Native.INPUT(); i.type = 1; i.u.ki.scan = c; i.u.ki.flags = 4 | up; keys.Add(i); }
      if (keys.Count >= 40) Flush(keys);
    }
    Flush(keys);
  }
  static void Flush(List<Native.INPUT> keys) {
    if (keys.Count == 0) return;
    if (Native.SendInput((uint)keys.Count, keys.ToArray(), Marshal.SizeOf(typeof(Native.INPUT))) != keys.Count) throw new Problem(Blocked);
    keys.Clear(); Thread.Sleep(4);
  }
  static readonly Dictionary<string, ushort> Names = new Dictionary<string, ushort> {
    {"ctrl",0x11},{"control",0x11},{"shift",0x10},{"alt",0x12},{"win",0x5B},{"enter",0x0D},{"return",0x0D},{"esc",0x1B},{"escape",0x1B},{"tab",9},{"space",0x20},{"backspace",8},{"delete",0x2E},{"del",0x2E},{"insert",0x2D},
    {"home",0x24},{"end",0x23},{"pageup",0x21},{"pagedown",0x22},{"left",0x25},{"up",0x26},{"right",0x27},{"down",0x28},{"plus",0xBB},{"minus",0xBD},{"menu",0x5D},{"printscreen",0x2C} };
  static List<ushort> Mods(string s) {
    List<ushort> keys = new List<ushort>();
    foreach (string p in s.ToLowerInvariant().Split(new[] { '+', ' ' }, StringSplitOptions.RemoveEmptyEntries)) {
      if (p != "ctrl" && p != "shift" && p != "alt") throw new Problem("mods can be ctrl, shift and alt");
      keys.Add(Names[p]);
    }
    return keys;
  }
  static void Chord(string s, int ms) {
    List<ushort> keys = new List<ushort>();
    foreach (string part in s.Trim().ToLowerInvariant().Split('+')) {
      string p = part.Trim(); ushort vk; int f;
      if (Names.TryGetValue(p, out vk)) keys.Add(vk);
      else if (p.Length > 1 && p[0] == 'f' && int.TryParse(p.Substring(1), out f) && f >= 1 && f <= 24) keys.Add((ushort)(0x6F + f));
      else if (p.Length == 1 && Native.VkKeyScan(p[0]) != -1) {
        short v = Native.VkKeyScan(p[0]);
        if ((v & 0x100) != 0 && !keys.Contains(0x10)) keys.Add(0x10);
        keys.Add((ushort)(v & 0xFF));
      } else throw new Problem("unknown key \"" + p + "\" in \"" + s + "\"");
    }
    int down = 0;
    try { foreach (ushort k in keys) { Key(k, false); down++; } Rest(ms); }
    finally { while (down-- > 0) Key(keys[down], true); } // never leave a key held
  }
}
