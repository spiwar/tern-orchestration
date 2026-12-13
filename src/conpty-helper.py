import ctypes,ctypes.wintypes as wt,sys,threading,os,socket,shutil,subprocess
resize_port=-1
if "--resize-port" in sys.argv:
 i=sys.argv.index("--resize-port");resize_port=int(sys.argv[i+1]);del sys.argv[i:i+2]
kernel32=ctypes.WinDLL('kernel32',use_last_error=True)
try: conpty=ctypes.CDLL(os.path.join(os.environ.get('LOCALAPPDATA',''),'Programs','Tern','conpty.dll'))
except Exception: conpty=kernel32
class COORD(ctypes.Structure):_fields_=[('X',ctypes.c_short),('Y',ctypes.c_short)]
class SA(ctypes.Structure):_fields_=[('nLength',wt.DWORD),('lpSecurityDescriptor',ctypes.c_void_p),('bInheritHandle',wt.BOOL)]
class SI(ctypes.Structure):
 _fields_=[('cb',wt.DWORD),('lpReserved',wt.LPWSTR),('lpDesktop',wt.LPWSTR),('lpTitle',wt.LPWSTR),('dwX',wt.DWORD),('dwY',wt.DWORD),('dwXSize',wt.DWORD),('dwYSize',wt.DWORD),('dwXCountChars',wt.DWORD),('dwYCountChars',wt.DWORD),('dwFillAttribute',wt.DWORD),('dwFlags',wt.DWORD),('wShowWindow',wt.WORD),('cbReserved2',wt.WORD),('lpReserved2',ctypes.c_void_p),('hStdInput',ctypes.c_void_p),('hStdOutput',ctypes.c_void_p),('hStdError',ctypes.c_void_p)]
class SIX(ctypes.Structure):_fields_=[('StartupInfo',SI),('lpAttributeList',ctypes.c_void_p)]
class PI(ctypes.Structure):_fields_=[('hProcess',ctypes.c_void_p),('hThread',ctypes.c_void_p),('pid',wt.DWORD),('tid',wt.DWORD)]
def pipe():
 sa=SA(ctypes.sizeof(SA),None,True);r=ctypes.c_void_p();w=ctypes.c_void_p()
 if not kernel32.CreatePipe(ctypes.byref(r),ctypes.byref(w),ctypes.byref(sa),0):raise ctypes.WinError(ctypes.get_last_error())
 return r,w
in_r,in_w=pipe();out_r,out_w=pipe();hpc=ctypes.c_void_p()
hr=conpty.CreatePseudoConsole(COORD(int(os.environ.get('COLUMNS','120')),32),in_r,out_w,0,ctypes.byref(hpc))
if hr:raise ctypes.WinError(hr)
size=ctypes.c_size_t();kernel32.InitializeProcThreadAttributeList(None,1,0,ctypes.byref(size))
buf=ctypes.create_string_buffer(size.value)
if not kernel32.InitializeProcThreadAttributeList(ctypes.byref(buf),1,0,ctypes.byref(size)):raise ctypes.WinError(ctypes.get_last_error())
hv=ctypes.c_void_p(hpc.value)
if not kernel32.UpdateProcThreadAttribute(ctypes.byref(buf),0,0x20016,hv,ctypes.sizeof(hv),None,None):raise ctypes.WinError(ctypes.get_last_error())
si=SIX();si.StartupInfo.cb=ctypes.sizeof(SIX);si.StartupInfo.dwFlags=0x100;si.lpAttributeList=ctypes.cast(buf,ctypes.c_void_p)
args=sys.argv[1:] or ['cmd.exe']
program=args[0]
if os.path.basename(program).lower() in ('tern','tern.exe','tern.com'):
 if not os.path.dirname(program):
  program=shutil.which('tern.com') or shutil.which('tern.exe') or program
 console_program=os.path.splitext(program)[0]+'.com'
 if os.path.isfile(console_program):program=console_program
 args[0]=program
cmd=subprocess.list2cmdline(args)
# tern.com needs a parent attached to the same console. Expand the command
# and its Windows-quoted arguments after cmd has parsed shell metacharacters.
if os.path.basename(program).lower()=='tern.com':
 os.environ['TERN_ORCH_CONPTY_PROGRAM']=program
 os.environ['TERN_ORCH_CONPTY_ARGS']=subprocess.list2cmdline(args[1:])
 cmd='cmd.exe /d /s /v:on /c ""!TERN_ORCH_CONPTY_PROGRAM!" !TERN_ORCH_CONPTY_ARGS!"'
line=ctypes.create_unicode_buffer(cmd);pi=PI()
if not kernel32.CreateProcessW(None,line,None,None,False,0x80000,None,os.getcwd(),ctypes.byref(si),ctypes.byref(pi)):raise ctypes.WinError(ctypes.get_last_error())
kernel32.CloseHandle(in_r);kernel32.CloseHandle(out_w)
kernel32.CloseHandle(pi.hThread)
shutdown=threading.Event()
input_lock=threading.Lock()
def send_input(data):
 with input_lock:
  while data:
   n=wt.DWORD()
   if not kernel32.WriteFile(in_w,data,len(data),ctypes.byref(n),None) or not n.value:return False
   data=data[n.value:]
  return True
def outthread():
 da_replied=False
 seen_tsp=False
 b=ctypes.create_string_buffer(65536)
 while True:
  got=wt.DWORD()
  if not kernel32.ReadFile(out_r,b,len(b),ctypes.byref(got),None) or not got.value:break
  data=b.raw[:got.value]
  if b"_tsp;" in data:seen_tsp=True
  # OpenConsole waits for DA1 before starting the child. The child's TSP probe goes to the outer terminal.
  if not seen_tsp and not da_replied and b"\x1b[c" in data:
   da_replied=True
   reply=b"\x1b[?1;0c"
   if not send_input(reply):break
   probe=b"\x1b[1t\x1b[c\x1b[?1004h\x1b[?9001h"
   data=data.replace(probe if probe in data else b"\x1b[c",b"",1)
  try:
   pending=memoryview(data)
   while pending:
    written=os.write(1,pending)
    if not written:raise EOFError
    pending=pending[written:]
  except (OSError,EOFError):break
 kernel32.CloseHandle(out_r)
 shutdown.set()
output=threading.Thread(target=outthread,daemon=True)
output.start()
def inthread():
 try:
  while not shutdown.is_set():
   x=os.read(0,65536)
   if not x or not send_input(x):break
 except OSError:pass
 shutdown.set()
threading.Thread(target=inthread,daemon=True).start()
if resize_port>=0:
 try:
  sock=socket.socket(socket.AF_INET,socket.SOCK_DGRAM);sock.bind(("127.0.0.1",resize_port));resize_port=sock.getsockname()[1]
  print(f"TERN_ORCH_RESIZE_PORT={resize_port}",file=sys.stderr,flush=True)
  def resize_thread():
   while True:
    try:
     d,_=sock.recvfrom(128);a=d.decode().strip().split(",");
     if shutdown.is_set():break
     if len(a)>=2:conpty.ResizePseudoConsole(hpc,COORD(int(a[0]),int(a[1])))
    except ValueError:continue
    except Exception:break
  threading.Thread(target=resize_thread,daemon=True).start()
 except Exception:pass
while not shutdown.is_set() and kernel32.WaitForSingleObject(pi.hProcess,50)==258:pass
shutdown.set()
conpty.ClosePseudoConsole(hpc)
output.join(timeout=1)
if kernel32.WaitForSingleObject(pi.hProcess,1000)==258:
 kernel32.TerminateProcess(pi.hProcess,1)
 kernel32.WaitForSingleObject(pi.hProcess,1000)
code=wt.DWORD()
kernel32.GetExitCodeProcess(pi.hProcess,ctypes.byref(code))
kernel32.CloseHandle(pi.hProcess)
sys.exit(code.value)
