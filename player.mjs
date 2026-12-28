import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('./player.ps1', import.meta.url))
const mediaError = 'Could not play this recitation. Check the file or connection and try again.'

// Use a private, inherited duplex pipe for mpv JSON IPC. Paths and relay URLs
// travel as JSON strings, never shell commands or process arguments.
function mpvPlayer(child, events, fail) {
  const ipc = child.stdio[3]
  const write = (...command) => ipc.write(JSON.stringify({ command }) + '\n')
  let pos = -1, dur = 0
  function receive(line) {
    let msg
    try { msg = JSON.parse(line) } catch { return }
    if (msg.event === 'file-loaded') events.started(dur)
    if (msg.request_id === 1 && msg.error !== 'success') fail(msg.error, mediaError)
    if (msg.event === 'end-file') {
      if (msg.reason === 'eof') events.ended()
      else fail(msg.file_error || msg.reason, mediaError)
    }
    if (msg.event !== 'property-change' || !Number.isFinite(msg.data)) return
    if (msg.name === 'duration') {
      dur = msg.data
      events.position(Math.max(0, pos), dur)
    } else if (msg.name === 'time-pos' && Math.floor(msg.data) !== pos) {
      pos = Math.floor(msg.data)
      events.position(pos, dur)
    }
  }
  function send(cmd, arg) {
    switch (cmd) {
      case 'load':
        write('observe_property', 1, 'time-pos')
        write('observe_property', 2, 'duration')
        ipc.write(JSON.stringify({ command: ['loadfile', arg], request_id: 1 }) + '\n')
        break
      case 'pause': case 'resume': write('set_property', 'pause', cmd === 'pause'); break
      case 'seek': write('seek', Number(arg), 'absolute+exact'); break
      case 'vol': write('set_property', 'volume', Math.round(arg * 100)); break
    }
  }
  return { input: ipc, output: ipc, receive, send }
}

function windowsPlayer(child, events, fail) {
  const send = (cmd, arg) => child.stdin.write(cmd + (arg == null ? '' : ' ' + arg) + '\n')
  function receive(line) {
    const [cmd, a, b] = line.split(' ')
    if (cmd === 'started') events.started(+a || 0)
    if (cmd === 'pos') events.position(+a, +b)
    if (cmd === 'ended') events.ended()
    if (cmd === 'error') fail(line, mediaError)
  }
  return { input: child.stdin, output: child.stdout, receive, send }
}

export function createPlayer(events, platform = process.platform, launch = spawn) {
  const linux = platform === 'linux'
  let current = null

  function close() {
    const old = current
    current = null
    old?.child.kill()
  }

  function start() {
    if (!linux && platform !== 'win32') throw new Error('Tilawa playback requires Linux or Windows.')
    // Orca filters environment variables. PipeWire needs the desktop runtime directory.
    const child = linux
      ? launch('mpv', ['--no-config', '--no-video', '--no-terminal', '--no-ytdl', '--idle=yes', '--input-ipc-client=fd://3'], {
          stdio: ['ignore', 'ignore', 'pipe', 'pipe'],
          env: { ...process.env, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}` }
        })
      : launch('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', script], { stdio: 'pipe', windowsHide: true })

    function fail(reason, message) {
      if (current?.child !== child) return
      close()
      events.log(`[player] ${reason}`)
      events.error(message || (linux ? 'Could not run mpv. Install mpv and make sure it is on PATH.' : 'Could not run the PowerShell audio helper.'))
    }
    child.on('error', (e) => fail(e.message))
    child.on('close', (code, signal) => fail(`player exited (${signal || code})`))
    child.stderr.on('data', (d) => events.log(`[player:err] ${String(d).trim().slice(0, 300)}`))
    child.stderr.on('error', (e) => fail(e.message))
    const player = (linux ? mpvPlayer : windowsPlayer)(child, events, fail)
    current = { child, ...player }
    player.input.on('error', (e) => fail(e.message))
    const lines = createInterface({ input: player.output })
    lines.on('error', (e) => fail(e.message))
    lines.on('line', (line) => { if (current?.child === child) player.receive(line) })
  }

  function load(file, volume) {
    // One mpv per track so late EOF and position events cannot affect its replacement.
    if (linux) close()
    if (!current) start()
    current.send('vol', volume)
    current.send('load', file)
  }
  function send(cmd, arg) {
    if (linux && cmd === 'stop') return close()
    current?.send(cmd, arg)
  }
  return { load, send, close }
}
