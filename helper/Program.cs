// irtool: raw infrared on Samsung TVs that have the SoC IR blaster (/dev/lirc0) and IR sniffer (/dev/lirc1).
//   irtool send <carrierHz> <duty%> <us,us,...>  pulse,space,pulse,... in microseconds; sent through /dev/lirc0
//   irtool learn <seconds>                       waits for one IR frame, prints "frame us,us,..." or "timeout"
//   irtool catalog <in.jsonl.gz> <out.tsv>       the Harmony catalogue -> a model search index (see Catalog)
//   irtool monitor <dir>                         while <dir>/monitor.on was touched in the last 20 s: every frame
//                                                goes to <dir>/rx.log as "<unix ms> us,us,...", a heartbeat to
//                                                <dir>/monitor.beat every 2 s
// Measured on an S93 (Tizen 9):
// - lirc0 drops the last two values of every write, so two padding values are appended.
// - lirc1 returns a count of u32 microsecond values per read; EPERM means nothing yet. It never blocks and poll()
//   always says ready. Values are lost unless it is read again at once, so the reader sleeps 2 ms while the line is
//   quiet (a frame starts with a long header) and reads without pausing from the first value until 60 ms of quiet.
//   Measured: 5 of 5 frames complete, about 6 % of one core while quiet. Only one reader gets complete frames.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;

static unsafe class P
{
    [DllImport("libc", SetLastError = true)] static extern int open(string path, int flags);
    [DllImport("libc", SetLastError = true)] static extern int close(int fd);
    [DllImport("libc", SetLastError = true)] static extern int ioctl(int fd, uint req, uint* arg);
    [DllImport("libc", SetLastError = true)] static extern int read(int fd, byte* buf, int n);
    [DllImport("libc", SetLastError = true)] static extern int write(int fd, byte* buf, int n);
    [DllImport("libc")] static extern int usleep(uint us);

    const int O_RDONLY = 0, O_WRONLY = 1, O_NONBLOCK = 0x800;
    const uint LIRC_SET_SEND_CARRIER = 0x40046913, LIRC_SET_SEND_DUTY_CYCLE = 0x40046915;
    const int MaxValues = 1024, FrameGapUs = 20000, QuietMs = 60, MinValues = 3;
    const uint IdleSleepUs = 2000;
    const long MaxLog = 262144;

    static int Fail(string msg) { Console.WriteLine("error " + msg); return 1; }

    static int Send(string[] a)
    {
        if (a.Length < 4) return Fail("usage: send <carrierHz> <duty> <us,us,...>");
        uint carrier, duty;
        if (!uint.TryParse(a[1], out carrier) || carrier < 20000 || carrier > 60000) return Fail("carrier must be 20000..60000");
        if (!uint.TryParse(a[2], out duty) || duty < 10 || duty > 70) return Fail("duty must be 10..70");
        var parts = a[3].Split(',');
        if (parts.Length < 1 || parts.Length > MaxValues) return Fail("1.." + MaxValues + " values");
        var v = new List<uint>();
        foreach (var p in parts) { uint x; if (!uint.TryParse(p, out x) || x < 20 || x > 500000) return Fail("bad value " + p); v.Add(x); }
        if (v.Count % 2 == 0) v.RemoveAt(v.Count - 1);          // a trailing space carries nothing
        v.Add(560); v.Add(560);                                  // the driver drops the last two values
        int fd = open("/dev/lirc0", O_WRONLY | O_NONBLOCK);
        if (fd < 0) return Fail("open /dev/lirc0 errno " + Marshal.GetLastWin32Error());
        try
        {
            if (ioctl(fd, LIRC_SET_SEND_CARRIER, &carrier) < 0) return Fail("carrier errno " + Marshal.GetLastWin32Error());
            if (ioctl(fd, LIRC_SET_SEND_DUTY_CYCLE, &duty) < 0) return Fail("duty errno " + Marshal.GetLastWin32Error());
            var arr = v.ToArray();
            fixed (uint* w = arr)
            {
                int n = write(fd, (byte*)w, arr.Length * 4);
                if (n != arr.Length * 4) return Fail("write " + n + " errno " + Marshal.GetLastWin32Error());
            }
        }
        finally { close(fd); }
        Console.WriteLine("sent " + (v.Count - 2));
        return 0;
    }

    // ---- the reader shared by learn and monitor ----
    static readonly List<uint> frame = new List<uint>();
    static bool started;                                         // true once the line was quiet: the next value starts a frame
    static Action<List<uint>> onFrame;

    static void Feed(uint* buf, int n)
    {
        for (int i = 0; i < n && i < 64; i++)
        {
            uint x = buf[i];
            if (x > FrameGapUs) { End(); started = true; }       // the long space before the next frame
            else if (started && frame.Count < MaxValues) frame.Add(x);
        }
    }
    static void End()
    {
        if (frame.Count % 2 == 0 && frame.Count > 0) frame.RemoveAt(frame.Count - 1);
        if (frame.Count >= MinValues && onFrame != null) onFrame(frame);
        frame.Clear();
    }

    // Reads until stop() says so. tick() runs about every 2 s while the line is quiet.
    static void Run(int fd, Func<bool> stop, Action tick)
    {
        uint* buf = stackalloc uint[64];
        // Run the hot path once first: the first, uncompiled pass is slow enough to lose values.
        var keep = onFrame; onFrame = null;
        buf[0] = 30000; for (int i = 1; i < 12; i++) buf[i] = 500; buf[12] = 30000;
        Feed(buf, 13); End(); onFrame = keep; started = false;
        while (read(fd, (byte*)buf, 256) > 0) { }                // drop what was waiting
        var sw = Stopwatch.StartNew(); long last = -100000, lastTick = 0;
        while (true)
        {
            int n = read(fd, (byte*)buf, 256);
            long now = sw.ElapsedMilliseconds;
            if (n > 0) { Feed(buf, n); last = now; continue; }
            if (now - last < QuietMs) continue;                  // inside a frame: read again at once
            if (frame.Count > 0) End();
            started = true;
            if (now - lastTick >= 2000) { lastTick = now; if (tick != null) tick(); }
            if (stop()) return;
            usleep(IdleSleepUs);
        }
    }

    static int Learn(string[] a)
    {
        int seconds;
        if (a.Length < 2 || !int.TryParse(a[1], out seconds) || seconds < 1 || seconds > 30) return Fail("usage: learn <1..30 seconds>");
        int fd = open("/dev/lirc1", O_RDONLY | O_NONBLOCK);
        if (fd < 0) return Fail("open /dev/lirc1 errno " + Marshal.GetLastWin32Error());
        List<uint> got = null;
        onFrame = f => { if (got == null) got = new List<uint>(f); };
        var sw = Stopwatch.StartNew();
        Console.WriteLine("listening"); Console.Out.Flush();
        try { Run(fd, () => got != null || sw.ElapsedMilliseconds > seconds * 1000L, null); }
        finally { close(fd); }
        Console.WriteLine(got != null ? "frame " + string.Join(",", got) : "timeout");
        return got != null ? 0 : 3;
    }

    static int Monitor(string[] a)
    {
        if (a.Length < 2 || !Directory.Exists(a[1])) return Fail("usage: monitor <dir>");
        string dir = a[1], on = Path.Combine(dir, "monitor.on"), rx = Path.Combine(dir, "rx.log"), beat = Path.Combine(dir, "monitor.beat");
        int fd = open("/dev/lirc1", O_RDONLY | O_NONBLOCK);
        if (fd < 0) return Fail("open /dev/lirc1 errno " + Marshal.GetLastWin32Error());
        onFrame = f =>
        {
            try
            {
                var fi = new FileInfo(rx);
                if (fi.Exists && fi.Length > MaxLog) File.WriteAllText(rx, "");   // the reader sees the file shrink
                File.AppendAllText(rx, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + " " + string.Join(",", f) + "\n");
            }
            catch (Exception) { /* the folder is gone: the next tick stops */ }
        };
        bool stop = false;
        Action tick = () =>
        {
            try { stop = !File.Exists(on) || (DateTime.UtcNow - File.GetLastWriteTimeUtc(on)).TotalSeconds > 20; }
            catch (Exception) { stop = true; }
            try { File.WriteAllText(beat, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds().ToString()); } catch (Exception) { stop = true; }
        };
        tick();
        try { if (!stop) Run(fd, () => stop, tick); }
        finally { close(fd); try { File.Delete(beat); } catch (Exception) { } }
        return 0;
    }

    // catalog <catalog_raw.jsonl.gz> <out.tsv>: the Logitech Harmony archive's catalogue (one JSON object per device per
    // line, 375 MB unpacked) -> "id<TAB>type<TAB>brand<TAB>model" lines, streamed, for the Shard's model search.


    // ---- Samsung smart remote over Bluetooth (the universal-remote path of the TV's mbr-daemon) ----
    // send_mbr_data prepends 0x22 (code set upload), send_mbr_cmd prepends 0x20 (transmit from a slot).
    [DllImport("libbluetooth-api.so.1")] static extern int bluetooth_product_hid_get_smart_rc_address(byte* addr);
    [DllImport("libbluetooth-api.so.1")] static extern int bluetooth_product_hid_send_mbr_data(byte* addr, byte* data, uint len);
    [DllImport("libbluetooth-api.so.1")] static extern int bluetooth_product_hid_send_mbr_cmd(byte* addr, byte* data, uint len);
    [DllImport("libbluetooth-api.so.1")] static extern int bluetooth_product_hid_get_smart_rc_connection_status(int* connected);
    static byte[] Hex(string h)
    {
        h = h.Replace(" ", "").Replace(":", "");
        var b = new byte[h.Length / 2];
        for (int i = 0; i < b.Length; i++) b[i] = Convert.ToByte(h.Substring(i * 2, 2), 16);
        return b;
    }
    static int Rc(string[] a)
    {
        var addr = new byte[64];
        int r;
        fixed (byte* p = addr) r = bluetooth_product_hid_get_smart_rc_address(p);
        if (r != 0) return Fail("remote address: error " + r);
        // the service answers with the text "F8:4E:58:..."; the send calls take the 6 address bytes
        var text = System.Text.Encoding.ASCII.GetString(addr, 0, 17);
        var bin = Hex(text);
        Array.Clear(addr, 0, addr.Length); Array.Copy(bin, addr, 6);
        Console.WriteLine("addr " + text);
        int conn = -1;
        r = bluetooth_product_hid_get_smart_rc_connection_status(&conn);
        Console.WriteLine("connected " + conn + " (status " + r + ")");
        if (a[1] == "wait")                                   // the remote connects only after a key press
        {
            var until = DateTime.UtcNow.AddSeconds(240);
            while (conn != 1 && DateTime.UtcNow < until) { usleep(150000); bluetooth_product_hid_get_smart_rc_connection_status(&conn); }
            Console.WriteLine("connected " + conn);
            if (conn != 1) return Fail("the remote did not connect");
            usleep(300000);
        }
        for (int i = 2; i + 1 < a.Length; i += 2)              // pairs: data|cmd <hex>
        {
            var d = Hex(a[i + 1]);
            fixed (byte* p = addr) fixed (byte* q = d)
                r = a[i] == "data" ? bluetooth_product_hid_send_mbr_data(p, q, (uint)d.Length) : bluetooth_product_hid_send_mbr_cmd(p, q, (uint)d.Length);
            Console.WriteLine(a[i] + " " + a[i + 1] + " -> " + r);
            if (r != 0) return 1;
            usleep(30000);
        }
        return 0;
    }

    static int Main(string[] a)
    {
        if (RuntimeInformation.ProcessArchitecture != Architecture.Arm) return Fail("32-bit ARM TV only");
        if (a.Length > 0 && a[0] == "send") return Send(a);
        if (a.Length > 0 && a[0] == "learn") return Learn(a);
        if (a.Length > 0 && a[0] == "monitor") return Monitor(a);
        if (a.Length > 1 && a[0] == "rc") return Rc(a);
        return Fail("usage: send | learn | monitor | rc info [data|cmd <hex>]...");
    }
}
