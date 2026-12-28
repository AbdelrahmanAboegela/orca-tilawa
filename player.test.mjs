import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { spawn } from 'node:child_process'
import { setImmediate } from 'node:timers/promises'
import { createPlayer } from './player.mjs'

function fixture(platform) {
  const children = [], events = []
  const callbacks = Object.fromEntries(['log', 'error', 'started', 'position', 'ended'].map(
    name => [name, (...args) => events.push([name, ...args])]
  ))
  const player = createPlayer(callbacks, platform, (name, args) => {
    const child = new EventEmitter()
    const ipc = new PassThrough()
    const commands = []
    ipc.write = line => commands.push(JSON.parse(line).command)
    Object.assign(child, {
      name, args, commands, ipc, stdio: [null, null, null, ipc],
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      kill() { child.killed = true }
    })
    child.stdin.on('data', data => commands.push(data.toString()))
    children.push(child)
    return child
  })
  return { player, events, children }
}

test('mpv controls, progress and replacement ignore late events', { skip: process.platform !== 'linux' }, async () => {
  const { player, children, events } = fixture('linux')
  player.send('vol', 0.2)
  assert.equal(children.length, 0)
  const path = '/tmp/001 "test"\nسورة.mp3'
  player.load(path, 0.3)
  const [first] = children
  assert.equal(first.name, 'mpv')
  assert.ok(first.args.includes('--input-ipc-client=fd://3'))
  assert.deepEqual(first.commands[0], ['set_property', 'volume', 30])
  assert.deepEqual(first.commands.at(-1), ['loadfile', path])
  player.send('pause')
  player.send('seek', 10)
  player.send('resume')
  player.send('vol', 0.37)
  assert.deepEqual(first.commands.slice(-4), [
    ['set_property', 'pause', true], ['seek', 10, 'absolute+exact'],
    ['set_property', 'pause', false], ['set_property', 'volume', 37]
  ])
  first.ipc.push('{"event":"file-loaded"}\n')
  first.ipc.push('{"event":"property-change","name":"duration","data":20}\n')
  first.ipc.push('{"event":"property-change","name":"time-pos","data":10.5}\n')
  await setImmediate()
  player.load('/tmp/002.mp3', 0.37)
  assert.ok(first.killed)
  const eof = '{"event":"end-file","reason":"eof"}\n'
  first.ipc.push(eof)
  first.emit('close', 1)
  children[1].ipc.push(eof)
  await setImmediate()
  assert.deepEqual(events, [['started', 0], ['position', 0, 20], ['position', 10, 20], ['ended']])
  player.send('stop')
  assert.ok(children[1].killed)
})

test('missing executable reports an error without crashing', async () => {
  const message = await new Promise(resolve => {
    const player = createPlayer({ log() {}, error: resolve }, process.platform === 'linux' ? 'linux' : 'win32',
      (_, args, options) => spawn('tilawa-nonexistent-player', args, options))
    player.load('test.mp3', 1)
  })
  assert.match(message, /mpv|PowerShell/)
})

test('Windows helper protocol, broken pipe and retry', async () => {
  const { player, children, events } = fixture('win32')
  player.load('C:\\My files\\001.mp3', 0.9)
  const [child] = children
  assert.equal(child.name, 'powershell.exe')
  assert.match(child.args.at(-1), /player\.ps1$/)
  player.send('pause')
  await setImmediate()
  assert.equal(child.commands.join(''), 'vol 0.9\nload C:\\My files\\001.mp3\npause\n')
  child.stdout.write('ready\r\nstar')
  child.stdout.write('ted 30\r\npos 1 30\r\nended\r\n')
  await setImmediate()
  assert.deepEqual(events, [['started', 30], ['position', 1, 30], ['ended']])
  child.stdin.emit('error', new Error('EPIPE'))
  child.emit('close', 1)
  assert.equal(events.filter(([name]) => name === 'error').length, 1)
  player.load('002.mp3', 1)
  player.close()
  assert.ok(children[1].killed)
})
