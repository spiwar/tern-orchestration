import errno
import fcntl
import os
import pty
import selectors
import socket
import struct
import sys
import termios
import tty


def resize(fd, cols, rows):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def write(fd, data):
    pending = memoryview(data)
    while pending:
        written = os.write(fd, pending)
        if not written:
            raise EOFError
        pending = pending[written:]


def main():
    _, _, port, *argv = sys.argv
    pid, master = pty.fork()
    if pid == 0:
        tty.setraw(0)
        os.execvp(argv[0], argv)

    resize(master, int(os.environ.get("COLUMNS", "120")), 32)
    with selectors.DefaultSelector() as events, socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as udp:
        udp.bind(("127.0.0.1", int(port)))
        print(f"TERN_ORCH_RESIZE_PORT={udp.getsockname()[1]}", file=sys.stderr, flush=True)
        events.register(udp, selectors.EVENT_READ)
        events.register(master, selectors.EVENT_READ)
        events.register(0, selectors.EVENT_READ)
        try:
            while True:
                for entry, _ in events.select():
                    if entry.fileobj is udp:
                        try:
                            cols, rows = map(int, udp.recv(128).split(b","))
                            resize(master, cols, rows)
                        except (ValueError, OverflowError, struct.error):
                            continue
                    elif entry.fd == master:
                        data = os.read(master, 65536)
                        if not data:
                            raise EOFError
                        write(1, data)
                    else:
                        data = os.read(0, 65536)
                        if not data:
                            raise EOFError
                        write(master, data)
        except EOFError:
            pass
        except OSError as error:
            if error.errno not in (errno.EIO, errno.EPIPE):
                raise
        finally:
            os.close(master)
            _, status = os.waitpid(pid, 0)
    return os.waitstatus_to_exitcode(status)


if __name__ == "__main__":
    sys.exit(main())
