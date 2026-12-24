/**
 * The part that touches Windows: one resident Windows PowerShell process with a
 * user32 surface, one JSON line in, one JSON line out. Resident because
 * compiling the C# takes most of a second, which every click would pay again.
 *
 * Everything here is in physical pixels, whatever the display scaling.
 *
 * It refuses to click or type into the windows of the process it was started
 * for ($Own). An agent that could press buttons in AgentLoca could approve its
 * own requests.
 *
 * C# 5 only: that is the compiler Windows PowerShell brings.
 */
export const HELPER = String.raw`param([int]$Own)
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
$out = New-Object System.IO.StreamWriter([Console]::OpenStandardOutput(), $utf8)
$out.AutoFlush = $true
$in = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), $utf8)
function Reply($o) { $out.WriteLine(($o | ConvertTo-Json -Compress -Depth 5)) }

if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') {
  Reply @{ ready = $false; error = 'This PC only allows approved PowerShell scripts (AppLocker or WDAC), so the screen, mouse and keyboard cannot be used.' }
  exit 1
}
try {
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public class Win { public string id; public string title; public int pid; public int x; public int y; public int width; public int height; public bool front; public bool minimized; }
public class Scr { public int x; public int y; public int width; public int height; public bool primary; }

public static class Loca {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx, dy; public uint data, flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort vk, scan; public uint flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Explicit)] struct UNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public UNION u; }
  [StructLayout(LayoutKind.Sequential)] struct MONITORINFO { public int size; public RECT monitor, work; public uint flags; }
  delegate bool WndProc(IntPtr h, IntPtr p);
  delegate bool MonProc(IntPtr m, IntPtr dc, IntPtr r, IntPtr p);

  [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint n, INPUT[] i, int size);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flags);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool on);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool EnumWindows(WndProc f, IntPtr p);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern int GetWindowLongW(IntPtr h, int i);
  [DllImport("user32.dll")] static extern bool EnumDisplayMonitors(IntPtr dc, IntPtr clip, MonProc f, IntPtr p);
  [DllImport("user32.dll")] static extern bool GetMonitorInfoW(IntPtr m, ref MONITORINFO i);
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr c);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern short VkKeyScanW(char c);
  [DllImport("user32.dll")] static extern uint MapVirtualKeyW(uint code, uint type);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int a, out RECT r, int size);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int a, out int v, int size);

  public static int Own;
  const string OURS = "That is AgentLoca's own window, which agents cannot click or type in. ";

  /** Per monitor v2, for this thread: without it Windows lies about positions on scaled displays. */
  public static void Dpi() { SetThreadDpiAwarenessContext(new IntPtr(-4)); }

  static int PidOf(IntPtr h) { uint pid; GetWindowThreadProcessId(h, out pid); return (int)pid; }
  static string TitleOf(IntPtr h) { StringBuilder s = new StringBuilder(512); GetWindowTextW(h, s, 512); return s.ToString(); }
  static IntPtr Handle(string id) {
    long n;
    IntPtr h = long.TryParse(id, out n) ? new IntPtr(n) : IntPtr.Zero;
    if (h == IntPtr.Zero || !IsWindow(h)) throw new Exception("That window is gone. Call list_windows again.");
    return h;
  }
  /** What you see of it: GetWindowRect includes invisible resize borders. */
  static RECT Bounds(IntPtr h) {
    RECT r;
    if (DwmGetWindowAttribute(h, 9, out r, Marshal.SizeOf(typeof(RECT))) != 0) GetWindowRect(h, out r);
    return r;
  }
  static Win Describe(IntPtr h) {
    RECT r = Bounds(h);
    return new Win { id = h.ToInt64().ToString(), title = TitleOf(h), pid = PidOf(h), x = r.L, y = r.T, width = r.R - r.L, height = r.B - r.T, front = h == GetForegroundWindow(), minimized = IsIconic(h) };
  }

  /** Front to back, without AgentLoca's own. */
  public static Win[] Windows() {
    List<Win> all = new List<Win>();
    EnumWindows(delegate(IntPtr h, IntPtr p) {
      int cloaked;
      if (!IsWindowVisible(h) || PidOf(h) == Own || TitleOf(h).Length == 0) return true;
      if ((GetWindowLongW(h, -20) & 0x80) != 0) return true; // tool window
      if (DwmGetWindowAttribute(h, 14, out cloaked, 4) == 0 && cloaked != 0) return true; // suspended or on another desktop
      Win w = Describe(h);
      if (w.minimized || (w.width > 40 && w.height > 40)) all.Add(w);
      return true;
    }, IntPtr.Zero);
    return all.ToArray();
  }
  public static Win Window(string id) { return Describe(Handle(id)); }
  public static Win Front() { IntPtr h = GetForegroundWindow(); return h == IntPtr.Zero ? null : Describe(h); }

  public static Scr[] Screens() {
    List<Scr> all = new List<Scr>();
    EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, delegate(IntPtr m, IntPtr dc, IntPtr r, IntPtr p) {
      MONITORINFO i = new MONITORINFO();
      i.size = Marshal.SizeOf(typeof(MONITORINFO));
      if (GetMonitorInfoW(m, ref i))
        all.Add(new Scr { x = i.monitor.L, y = i.monitor.T, width = i.monitor.R - i.monitor.L, height = i.monitor.B - i.monitor.T, primary = (i.flags & 1) != 0 });
      return true;
    }, IntPtr.Zero);
    return all.ToArray();
  }

  public static string Capture(int x, int y, int w, int h, int toW, int toH) {
    using (Bitmap full = new Bitmap(w, h, PixelFormat.Format24bppRgb)) {
      try { using (Graphics g = Graphics.FromImage(full)) g.CopyFromScreen(x, y, 0, 0, new Size(w, h), CopyPixelOperation.SourceCopy); }
      catch (Exception) { throw new Exception("Windows did not let the screen be captured. The PC may be locked, or it is showing an administrator prompt."); }
      if (toW == w && toH == h) return Jpeg(full);
      using (Bitmap small = new Bitmap(toW, toH, PixelFormat.Format24bppRgb)) {
        using (Graphics g = Graphics.FromImage(small)) {
          g.InterpolationMode = InterpolationMode.HighQualityBicubic;
          g.PixelOffsetMode = PixelOffsetMode.HighQuality;
          g.DrawImage(full, new Rectangle(0, 0, toW, toH), 0, 0, w, h, GraphicsUnit.Pixel);
        }
        return Jpeg(small);
      }
    }
  }
  static string Jpeg(Bitmap b) {
    foreach (ImageCodecInfo c in ImageCodecInfo.GetImageEncoders()) {
      if (c.MimeType != "image/jpeg") continue;
      using (EncoderParameters p = new EncoderParameters(1))
      using (MemoryStream m = new MemoryStream()) {
        p.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 82L);
        b.Save(m, c, p);
        return Convert.ToBase64String(m.ToArray());
      }
    }
    throw new Exception("This PC has no JPEG encoder.");
  }

  // ─── Input ───────────────────────────────────────────────────────────────

  static void Send(INPUT i) {
    if (SendInput(1, new INPUT[] { i }, Marshal.SizeOf(typeof(INPUT))) != 1)
      throw new Exception("Windows blocked the input. The PC may be locked, or an administrator prompt is open.");
  }
  static void Mouse(uint flags, int data) {
    INPUT i = new INPUT();
    i.u.mi.flags = flags;
    i.u.mi.data = unchecked((uint)data);
    Send(i);
  }
  static bool Extended(int vk) { return (vk >= 0x21 && vk <= 0x28) || vk == 0x2D || vk == 0x2E || vk == 0x5B; }
  /** With the scan code, which is what games read. */
  public static void Key(int vk, bool up) {
    INPUT i = new INPUT();
    i.type = 1;
    i.u.ki.vk = (ushort)vk;
    i.u.ki.scan = (ushort)MapVirtualKeyW((uint)vk, 0);
    i.u.ki.flags = (up ? 2u : 0u) | (Extended(vk) ? 1u : 0u);
    Send(i);
  }
  static void Unicode(char c, bool up) {
    INPUT i = new INPUT();
    i.type = 1;
    i.u.ki.scan = (ushort)c;
    i.u.ki.flags = 4u | (up ? 2u : 0u);
    Send(i);
  }

  static IntPtr RootAt(int x, int y) { POINT p; p.X = x; p.Y = y; return GetAncestor(WindowFromPoint(p), 2); }

  /** Is this spot really the window the agent was looking at? */
  static void CheckSpot(int x, int y, string expect) {
    IntPtr root = RootAt(x, y);
    if (PidOf(root) == Own) throw new Exception(OURS + "Bring the window you need in front of it with switch_window.");
    if (String.IsNullOrEmpty(expect)) return;
    IntPtr want = Handle(expect);
    // Menus and dropdowns are windows of their own, from the same program.
    if (root != want && PidOf(root) != PidOf(want))
      throw new Exception("Another window (\"" + TitleOf(root) + "\") covers that spot. Bring yours to the front with switch_window first.");
  }
  static void To(int x, int y) {
    SetCursorPos(x, y);
    // SetCursorPos alone sends no movement, and hover effects wait for one.
    Mouse(1, 0);
    Thread.Sleep(20);
  }

  public static void Move(int x, int y, string expect) { CheckSpot(x, y, expect); To(x, y); }
  public static void Click(int x, int y, string expect, string button, int times) {
    CheckSpot(x, y, expect);
    uint down = button == "right" ? 8u : button == "middle" ? 0x20u : 2u;
    To(x, y);
    for (int i = 0; i < times; i++) {
      if (i > 0) Thread.Sleep(60);
      Mouse(down, 0);
      Thread.Sleep(15);
      Mouse(down * 2, 0);
    }
  }
  public static void Drag(int x, int y, int x2, int y2, string expect) {
    CheckSpot(x, y, expect);
    if (PidOf(RootAt(x2, y2)) == Own) throw new Exception(OURS + "Pick another place to let go.");
    To(x, y);
    Mouse(2, 0);
    try {
      // In steps: programs that follow the pointer ignore a jump.
      for (int i = 1; i <= 20; i++) {
        SetCursorPos(x + (x2 - x) * i / 20, y + (y2 - y) * i / 20);
        Mouse(1, 0);
        Thread.Sleep(12);
      }
      Thread.Sleep(40);
    } finally { Mouse(4, 0); }
  }
  public static void Scroll(int x, int y, string expect, int dx, int dy) {
    Move(x, y, expect);
    for (int i = 0; i < Math.Abs(dy); i++) { Mouse(0x800, dy > 0 ? 120 : -120); Thread.Sleep(25); }
    for (int i = 0; i < Math.Abs(dx); i++) { Mouse(0x1000, dx > 0 ? 120 : -120); Thread.Sleep(25); }
  }

  /** The window that gets the keys. Fails if that is AgentLoca, or no longer the expected one. */
  public static string Focus(string expect) {
    IntPtr h = GetForegroundWindow();
    if (PidOf(h) == Own) throw new Exception(OURS + "It is in front right now. Go to the window you need with switch_window first.");
    string id = h.ToInt64().ToString();
    if (!String.IsNullOrEmpty(expect) && id != expect) throw new Exception("FOCUS");
    return id;
  }

  public static void Type(string s) {
    foreach (char c in s) {
      if (c == '\r') continue;
      int vk = c == '\n' ? 0x0D : c == '\t' ? 0x09 : 0;
      bool shift = false;
      if (vk == 0) {
        // Real keys first: Chromium ignores typed characters that carry no key.
        // Not for Ctrl and Alt combinations, which differ by keyboard layout.
        short k = VkKeyScanW(c);
        if (k != -1 && (k & 0x600) == 0) { vk = k & 0xFF; shift = (k & 0x100) != 0; }
      }
      if (vk == 0) { Unicode(c, false); Unicode(c, true); }
      else {
        if (shift) Key(0x10, false);
        try { Key(vk, false); Key(vk, true); } finally { if (shift) Key(0x10, true); }
      }
      Thread.Sleep(1);
    }
  }

  /** Virtual key of a one-character key name, plus 0x100 when it needs Shift. 0 = none. */
  public static int Char(string c) {
    short k = VkKeyScanW(c[0]);
    return k == -1 || (k & 0x600) != 0 ? 0 : k & 0x1FF;
  }

  public static void Switch(string id) {
    IntPtr h = Handle(id);
    if (PidOf(h) == Own) throw new Exception(OURS);
    if (IsIconic(h)) ShowWindow(h, 9);
    IntPtr now = GetForegroundWindow();
    uint pid;
    uint me = GetCurrentThreadId();
    uint other = now == IntPtr.Zero ? 0 : GetWindowThreadProcessId(now, out pid);
    // Windows only lets the program in front hand the front over, so join it.
    bool joined = other != 0 && other != me && AttachThreadInput(me, other, true);
    try { BringWindowToTop(h); SetForegroundWindow(h); }
    finally { if (joined) AttachThreadInput(me, other, false); }
    for (int i = 0; i < 20 && GetForegroundWindow() != h; i++) {
      Thread.Sleep(25);
      // Or to one that just had a key press.
      if (i == 8) { Key(0x87, false); Key(0x87, true); SetForegroundWindow(h); }
    }
    if (GetForegroundWindow() != h) throw new Exception("Windows did not bring that window to the front. Try clicking it, or its button on the taskbar.");
  }
}
"@
} catch {
  Reply @{ ready = $false; error = "The screen helper could not start: $($_.Exception.Message)" }
  exit 1
}
[Loca]::Own = $Own

$keys = @{
  'enter'=0x0D;'return'=0x0D;'tab'=0x09;'esc'=0x1B;'escape'=0x1B;'space'=0x20;'backspace'=0x08;'delete'=0x2E;'del'=0x2E;
  'insert'=0x2D;'home'=0x24;'end'=0x23;'pageup'=0x21;'pagedown'=0x22;'up'=0x26;'down'=0x28;'left'=0x25;'right'=0x27;
  'ctrl'=0x11;'control'=0x11;'shift'=0x10;'alt'=0x12;'win'=0x5B;'windows'=0x5B;'super'=0x5B;'meta'=0x5B;'cmd'=0x5B;
  'capslock'=0x14;'printscreen'=0x2C;'plus'=0xBB
}
1..12 | ForEach-Object { $keys["f$_"] = 0x6F + $_ }

function KeyCodes($names) {
  $codes = @()
  foreach ($n in $names) {
    if ($keys.ContainsKey($n)) { $codes += $keys[$n]; continue }
    $code = 0
    if ($n.Length -eq 1) { $code = [Loca]::Char($n) }
    if ($code -eq 0) { throw "There is no key called $n." }
    if (($code -band 0x100) -and -not ($codes -contains 0x10)) { $codes += 0x10 }
    $codes += ($code -band 0xFF)
  }
  return ,$codes
}

Reply @{ ready = $true }
while ($null -ne ($line = $in.ReadLine())) {
  $r = @{ ok = $true }
  $jpeg = $null
  try {
    [Loca]::Dpi()
    $c = $line | ConvertFrom-Json
    switch ($c.op) {
      'screens' { $r.screens = @([Loca]::Screens()) }
      'windows' {
        $r.windows = @([Loca]::Windows() | ForEach-Object {
          $w = $_ | Select-Object id, title, x, y, width, height, front, minimized, app
          $w.app = try { (Get-Process -Id $_.pid).ProcessName } catch { '' }
          $w
        })
      }
      'window'  { $r.window = [Loca]::Window($c.id) }
      'capture' {
        $jpeg = [Loca]::Capture($c.x, $c.y, $c.width, $c.height, $c.toWidth, $c.toHeight)
        $r.front = [Loca]::Front()
        $r.own = ($null -ne $r.front) -and ($r.front.pid -eq $Own)
      }
      'move'    { [Loca]::Move($c.x, $c.y, $c.expect) }
      'click'   { [Loca]::Click($c.x, $c.y, $c.expect, $c.button, $c.times) }
      'drag'    { [Loca]::Drag($c.x, $c.y, $c.toX, $c.toY, $c.expect) }
      'scroll'  { [Loca]::Scroll($c.x, $c.y, $c.expect, $c.dx, $c.dy) }
      'type'    { $r.front = [Loca]::Focus($c.expect); [Loca]::Type([string]$c.text) }
      'keydown' {
        $codes = KeyCodes $c.keys
        [void][Loca]::Focus('')
        foreach ($k in $codes) { [Loca]::Key($k, $false) }
      }
      'keyup'   {
        $codes = KeyCodes $c.keys
        [array]::Reverse($codes)
        foreach ($k in $codes) { [Loca]::Key($k, $true) }
      }
      'switch'  { [Loca]::Switch($c.id) }
      default   { throw "unknown op $($c.op)" }
    }
  } catch {
    $e = $_.Exception
    while ($e.InnerException) { $e = $e.InnerException }
    $r = @{ ok = $false; error = $e.Message }
    $jpeg = $null
  }
  # Exactly one line each, or every later answer goes to the wrong question.
  $json = $r | ConvertTo-Json -Compress -Depth 5
  if ($jpeg) { $json = $json.Substring(0, $json.Length - 1) + ',"jpeg":"' + $jpeg + '"}' }
  $out.WriteLine($json)
}
`
