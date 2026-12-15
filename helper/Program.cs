// irtool: raw infrared on Samsung TVs that have the SoC IR blaster (/dev/lirc0) and IR sniffer (/dev/lirc1).
//   irtool send <carrierHz> <duty%> <us,us,...>  pulse,space,pulse,... in microseconds; sent through /dev/lirc0
//   irtool monitor <dir>                         while <dir>/monitor.on was touched in the last 20 s: every frame
//                                                goes to <dir>/rx.log as "<unix ms> us,us,...", a heartbeat to
//                                                <dir>/monitor.beat every 2 s
// Measured on an S93 (Tizen 9):
// - lirc0 drops the last two values of every write, so two padding values are appended.
// - lirc1 returns a count of u32 microsecond values per read; EPERM means nothing yet. It never blocks and poll()
//   always says ready. Values are lost unless it is read again at once, so the reader sleeps 2 ms while the line is
//   quiet (a frame starts with a long header) and reads without pausing from the first value until 60 ms of quiet.
//   Measured: 5 of 5 frames complete, about 6 % of one core while quiet. Only one reader gets complete frames.
// Measured on a Q80A (Tizen 6): the same padding is right, but lirc1 delivers the LAST MARK of a transmission only
// with the next reception, so a frame arrives ending on its last space (see End).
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

    // ---- the reader of the IR sniffer (monitor) ----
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
        if (frame.Count % 2 == 0 && frame.Count > 0)
        {
            uint mark = PendingMark();
            if (mark > 0) frame.Add(mark);                       // the closing mark has not been delivered yet
            else frame.RemoveAt(frame.Count - 1);                // a trailing gap carries nothing
        }
        if (frame.Count >= MinValues && onFrame != null) onFrame(frame);
        frame.Clear();
    }

    // A frame with an even count ends on a space. If that space is an ordinary data space (not longer than the frame's
    // other data spaces, plus jitter), the mark after it is still in the driver: returns the frame's median mark to
    // close it with. Returns 0 for a trailing gap, or a frame too short to tell.
    static uint PendingMark()
    {
        int n = frame.Count;
        if (n < 6) return 0;
        uint longest = 0;
        var marks = new List<uint>();
        for (int i = 3; i < n - 1; i += 2) if (frame[i] > longest) longest = frame[i];
        if (frame[n - 1] > longest + longest / 4) return 0;
        for (int i = 2; i < n; i += 2) marks.Add(frame[i]);      // without the header mark
        marks.Sort();
        return marks[marks.Count / 2];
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

    static int Main(string[] a)
    {
        if (RuntimeInformation.ProcessArchitecture != Architecture.Arm) return Fail("32-bit ARM TV only");
        if (a.Length > 0 && a[0] == "send") return Send(a);
        if (a.Length > 0 && a[0] == "monitor") return Monitor(a);
        return Fail("usage: send | monitor");
    }
}
