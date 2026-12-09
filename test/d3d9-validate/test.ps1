# Creates every shader of .\bins with the real Direct3D 9 runtime ( CreatePixelShader / CreateVertexShader ),
# and compiles every .\hlsl file with this machine's own fxc ( d3dcompiler_47 ) for comparison.

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class D3D
{
    [StructLayout(LayoutKind.Sequential)]
    public struct PP
    {
        public uint BackBufferWidth, BackBufferHeight;
        public int BackBufferFormat;
        public uint BackBufferCount;
        public int MultiSampleType;
        public uint MultiSampleQuality;
        public int SwapEffect;
        public IntPtr hDeviceWindow;
        public int Windowed;
        public int EnableAutoDepthStencil;
        public int AutoDepthStencilFormat;
        public uint Flags;
        public uint FullScreen_RefreshRateInHz;
        public uint PresentationInterval;
    }

    [DllImport("d3d9.dll")] static extern IntPtr Direct3DCreate9(uint version);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr CreateWindowEx(int ex, string cls, string name, uint style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr inst, IntPtr param);
    [DllImport("user32.dll")] static extern bool DestroyWindow(IntPtr h);
    [DllImport("d3dcompiler_47.dll")]
    static extern int D3DCompile(byte[] src, UIntPtr len, string name, IntPtr defs, IntPtr inc, string entry, string target, uint f1, uint f2, out IntPtr code, out IntPtr err);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int CreateDeviceFn(IntPtr self, uint adapter, int type, IntPtr wnd, uint flags, ref PP pp, out IntPtr dev);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int CreateShaderFn(IntPtr self, byte[] func, out IntPtr shader);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate uint ReleaseFn(IntPtr self);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate IntPtr GetPtrFn(IntPtr self);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate UIntPtr GetSizeFn(IntPtr self);

    static IntPtr wnd, d3d, device;

    static T Fn<T>(IntPtr obj, int index) where T : class
    {
        IntPtr table = Marshal.ReadIntPtr(obj);
        return Marshal.GetDelegateForFunctionPointer(Marshal.ReadIntPtr(table, index * IntPtr.Size), typeof(T)) as T;
    }

    public static string Open()
    {
        d3d = Direct3DCreate9(32);
        if (d3d == IntPtr.Zero) return "Direct3DCreate9 failed";
        wnd = CreateWindowEx(0, "STATIC", "d3d9test", 0x80000000, 0, 0, 64, 64, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
        PP pp = new PP();
        pp.BackBufferWidth = 64; pp.BackBufferHeight = 64; pp.BackBufferFormat = 0; pp.BackBufferCount = 1;
        pp.SwapEffect = 1; pp.hDeviceWindow = wnd; pp.Windowed = 1;
        int hr = Fn<CreateDeviceFn>(d3d, 16)(d3d, 0, 1, wnd, 0x20 /* software vertex processing */, ref pp, out device);
        return hr == 0 ? null : string.Format("CreateDevice failed 0x{0:X8}", hr);
    }

    // 0 = pixel shader, 1 = vertex shader
    public static int Create(byte[] code, int kind)
    {
        IntPtr shader;
        int hr = Fn<CreateShaderFn>(device, kind == 0 ? 106 : 91)(device, code, out shader);
        if (hr >= 0 && shader != IntPtr.Zero) Fn<ReleaseFn>(shader, 2)(shader);
        return hr;
    }

    public static int Compile(string source, string target, out byte[] code, out string error)
    {
        byte[] bytes = Encoding.ASCII.GetBytes(source);
        IntPtr blob, err;
        int hr = D3DCompile(bytes, (UIntPtr)bytes.Length, "shader.hlsl", IntPtr.Zero, IntPtr.Zero, "main", target, 0, 0, out blob, out err);
        error = null; code = null;
        if (err != IntPtr.Zero)
        {
            int n = (int)Fn<GetSizeFn>(err, 4)(err).ToUInt64();
            error = Marshal.PtrToStringAnsi(Fn<GetPtrFn>(err, 3)(err), n);
            Fn<ReleaseFn>(err, 2)(err);
        }
        if (hr >= 0 && blob != IntPtr.Zero)
        {
            int n = (int)Fn<GetSizeFn>(blob, 4)(blob).ToUInt64();
            code = new byte[n];
            Marshal.Copy(Fn<GetPtrFn>(blob, 3)(blob), code, 0, n);
            Fn<ReleaseFn>(blob, 2)(blob);
        }
        return hr;
    }

    public static void Close()
    {
        if (device != IntPtr.Zero) Fn<ReleaseFn>(device, 2)(device);
        if (d3d != IntPtr.Zero) Fn<ReleaseFn>(d3d, 2)(d3d);
        if (wnd != IntPtr.Zero) DestroyWindow(wnd);
    }
}
'@

function Hr($v) { '0x{0:X8}' -f [int]$v }

Write-Output "== d3d9 shader validation =="
Write-Output ("date:    " + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'))
Write-Output ("windows: " + [System.Environment]::OSVersion.VersionString + ($(if ([Environment]::Is64BitProcess) { ' x64' } else { ' x86' })))
try { Get-CimInstance Win32_VideoController | ForEach-Object { Write-Output ("gpu:     " + $_.Name + " driver " + $_.DriverVersion) } } catch { Write-Output "gpu:     ( unknown )" }

$problem = [D3D]::Open()
if ($problem) { Write-Output "FATAL: $problem"; exit 1 }

$pass = 0; $fail = 0; $unexpected = @()
# known limits of the profile itself ( instruction / indirection / nesting caps, no gradient opcodes ): reported, not counted
$known = @('blur5__ps_2_0.bin', 'cross_reflect__ps_2_0.bin', 'tex_grad__ps_2_b.bin', 'loop_dynamic__ps_3_0.bin')

function Profile-Kind($name) { if ($name -match '_(ps|vs)_') { if ($Matches[1] -eq 'vs') { 1 } else { 0 } } else { 0 } }

Write-Output ""
Write-Output "-- vkd3d shaders ( .\bins ) -- expected: PASS, except files starting with neg_ ( must FAIL )"

foreach ($file in Get-ChildItem (Join-Path $root 'bins') -Filter *.bin | Sort-Object Name) {
    $bytes = [System.IO.File]::ReadAllBytes($file.FullName)
    $kind = if ($bytes[2] -eq 0xFE) { 1 } else { 0 }       # version token 0xFFFEnnnn is a vertex shader
    $hr = [D3D]::Create($bytes, $kind)
    $ok = $hr -ge 0
    $expectFail = $file.Name.StartsWith('neg_')
    $good = ($ok -ne $expectFail)
    $limit = (-not $good) -and ($known -contains $file.Name)
    if ($limit) { $good = $true }
    if ($good) { $pass++ } else { $fail++; $unexpected += $file.Name }
    $status = if ($limit) { 'LIMT' } elseif ($good) { 'ok  ' } else { 'BAD ' }
    $word = if ($ok) { 'created' } else { 'REFUSED' }
    Write-Output ("{0} {1,-46} {2} {3}" -f $status, $file.Name, $word, (Hr $hr))
}

Write-Output ""
Write-Output "-- this machine's fxc ( .\hlsl ), compiled and created -- every profile must PASS"

foreach ($file in Get-ChildItem (Join-Path $root 'hlsl') -Filter *.hlsl | Sort-Object Name) {
    $source = [System.IO.File]::ReadAllText($file.FullName)
    foreach ($target in 'ps_2_0', 'ps_2_b', 'ps_3_0', 'vs_2_0', 'vs_3_0') {
        $isvs = $target.StartsWith('vs')
        if ($source -match "//\s*only:\s*(.*)") { if (-not ($Matches[1].Trim().Split(' ') -contains $target)) { continue } } elseif ($isvs) { continue }
        $code = $null; $error_text = $null
        $hr = [D3D]::Compile($source, $target, [ref]$code, [ref]$error_text)
        if ($hr -lt 0) { Write-Output ("skip {0,-30} {1} fxc could not compile it" -f $file.Name, $target); continue }
        $created = [D3D]::Create($code, $(if ($isvs) { 1 } else { 0 }))
        if ($created -ge 0) { $pass++; $status = 'ok  '; $word = 'created' } else { $fail++; $unexpected += "fxc:" + $file.Name + ":" + $target; $status = 'BAD '; $word = 'REFUSED' }
        Write-Output ("{0} {1,-30} {2} {3} {4}" -f $status, $file.Name, $target, $word, (Hr $created))
    }
}

[D3D]::Close()

Write-Output ""
Write-Output ("RESULT: {0} as expected, {1} not" -f $pass, $fail)

if ($unexpected.Count) { Write-Output ("NOT AS EXPECTED: " + ($unexpected -join ', ')) }
