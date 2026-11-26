// Banco de pruebas, L4 (docs/_experiments/banco-de-pruebas/L4.md): el resumen de la captura de la placa de la VM.
// Lo que prueba que "nada salio": un paquete unicast a una direccion de afuera de la red simulada cuenta en `fuera`;
// ARP, la red interna, la difusion y el multicast no. Una captura cortada o que no es pcap se marca ilegible.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { summarizePcap } from '../../src/main/lab-net'

function globalHeader(linktype = 1, bigEndian = false): Buffer {
  const h = Buffer.alloc(24)
  if (bigEndian) {
    h.writeUInt32BE(0xa1b2c3d4, 0); h.writeUInt16BE(2, 4); h.writeUInt16BE(4, 6); h.writeUInt32BE(65535, 16); h.writeUInt32BE(linktype, 20)
  } else {
    h.writeUInt32LE(0xa1b2c3d4, 0); h.writeUInt16LE(2, 4); h.writeUInt16LE(4, 6); h.writeUInt32LE(65535, 16); h.writeUInt32LE(linktype, 20)
  }
  return h
}

function record(frame: Buffer, bigEndian = false): Buffer {
  const h = Buffer.alloc(16)
  if (bigEndian) { h.writeUInt32BE(frame.length, 8); h.writeUInt32BE(frame.length, 12) } else { h.writeUInt32LE(frame.length, 8); h.writeUInt32LE(frame.length, 12) }
  return Buffer.concat([h, frame])
}

function ether(type: number, payload: Buffer): Buffer {
  const h = Buffer.alloc(14)
  h.fill(0xaa, 0, 6); h.fill(0xbb, 6, 12); h.writeUInt16BE(type, 12)
  return Buffer.concat([h, payload])
}

function ipv4(dst: number[], proto: number, dstPort = 0): Buffer {
  const ip = Buffer.alloc(20)
  ip[0] = 0x45; ip[9] = proto
  ip.set([10, 66, 0, 10], 12); ip.set(dst, 16)
  const l4 = Buffer.alloc(8); l4.writeUInt16BE(50000, 0); l4.writeUInt16BE(dstPort, 2)
  return ether(0x0800, Buffer.concat([ip, l4]))
}

function ipv6(dst: number[]): Buffer {
  const ip = Buffer.alloc(40)
  ip[0] = 0x60
  ip.set(dst, 24)
  return ether(0x86dd, ip)
}

const fe80 = [0xfe, 0x80, ...Array(13).fill(0), 1]
const ff02 = [0xff, 0x02, ...Array(13).fill(0), 1]
const global6 = [0x20, 0x01, 0x0d, 0xb8, ...Array(11).fill(0), 1]

test('L4, captura: ARP, red interna, difusion y multicast no son "fuera"; un unicast de afuera si, con su destino', () => {
  const pcap = Buffer.concat([
    globalHeader(),
    record(ether(0x0806, Buffer.alloc(28))),
    record(ipv4([10, 66, 0, 1], 17, 53)),
    record(ipv4([255, 255, 255, 255], 17, 67)),
    record(ipv4([10, 66, 0, 255], 17, 137)),
    record(ipv4([224, 0, 0, 251], 17, 5353)),
    record(ipv6(ff02)),
    record(ipv6(fe80)),
    record(Buffer.alloc(10))
  ])
  const clean = summarizePcap(pcap)
  assert.deepEqual(clean, { total: 8, arp: 1, interna: 2, difusion: 4, fuera: 0, otros: 1, destinosFuera: [], ilegible: false })

  const leaked = summarizePcap(Buffer.concat([
    pcap,
    record(ipv4([203, 0, 113, 77], 6, 443)),
    record(ipv4([203, 0, 113, 77], 6, 443)),
    record(ipv4([8, 8, 8, 8], 17, 53)),
    record(ipv6(global6))
  ]))
  assert.equal(leaked.fuera, 4)
  assert.deepEqual(leaked.destinosFuera, ['203.0.113.77:443/tcp', '8.8.8.8:53/udp', '[2001:db8:0:0:0:0:0:1]/ipv6'])
  assert.equal(leaked.ilegible, false)
})

test('L4, captura: big-endian y VLAN; una captura cortada, otro formato o vacia es ilegible (no prueba nada)', () => {
  const be = summarizePcap(Buffer.concat([globalHeader(1, true), record(ipv4([203, 0, 113, 9], 6, 80), true)]))
  assert.equal(be.fuera, 1)
  const vlanFrame = (() => {
    const inner = ipv4([1, 2, 3, 4], 17, 9)
    const tag = Buffer.alloc(4); tag.writeUInt16BE(0x0800, 2)
    const h = Buffer.from(inner.subarray(0, 12))
    const vlanType = Buffer.alloc(2); vlanType.writeUInt16BE(0x8100, 0)
    return Buffer.concat([h, vlanType, tag, inner.subarray(14)])
  })()
  assert.equal(summarizePcap(Buffer.concat([globalHeader(), record(vlanFrame)])).fuera, 1)

  const full = Buffer.concat([globalHeader(), record(ipv4([10, 66, 0, 1], 17, 53))])
  assert.equal(summarizePcap(full.subarray(0, full.length - 3)).ilegible, true, 'cortada')
  assert.equal(summarizePcap(Buffer.from('no es un pcap, son unos bytes cualquiera')).ilegible, true)
  assert.equal(summarizePcap(Buffer.alloc(0)).ilegible, true)
  assert.equal(summarizePcap(globalHeader(101)).ilegible, true, 'otro tipo de enlace')
  assert.deepEqual(summarizePcap(globalHeader()), { total: 0, arp: 0, interna: 0, difusion: 0, fuera: 0, otros: 0, destinosFuera: [], ilegible: false })
})

test('L4, la placa de la VM: sin red, ninguna; con red simulada, solo la 1 en la red interna del laboratorio', async () => {
  const { nicProblem } = await import('../../src/main/lab-vm')
  const none = Object.fromEntries(Array.from({ length: 8 }, (_v, i) => [`nic${i + 1}`, 'none']))
  assert.equal(nicProblem(none, false), null)
  assert.equal(nicProblem({}, false), null, 'sin claves = sin placas')
  assert.match(String(nicProblem({ ...none, nic1: 'nat' }, false)), /placa 1 es "nat"/)
  assert.match(String(nicProblem({ ...none, nic4: 'bridged' }, false)), /placa 4/)
  assert.match(String(nicProblem({ ...none, nic1: 'intnet', intnet1: 'amatista-sim' }, false)), /placa 1/, 'sin red simulada, ni la interna')
  assert.equal(nicProblem({ ...none, nic1: 'intnet', intnet1: 'amatista-sim' }, true), null)
  assert.match(String(nicProblem({ ...none, nic1: 'nat' }, true)), /no la red interna/, 'un limpio-red con NAT no arranca')
  assert.match(String(nicProblem({ ...none, nic1: 'intnet', intnet1: 'otra-red' }, true)), /"otra-red"/)
  assert.match(String(nicProblem({ ...none, nic1: 'intnet', intnet1: 'amatista-sim', nic2: 'nat' }, true)), /placa 2/)
  assert.match(String(nicProblem(none, true)), /placa 1 es "none"/)
})

test('L4, el resumen de red guardado se revalida al leerlo; L6, el modo manual corre el agente con su ruta real', async () => {
  const { validateNetTrace } = await import('../../src/shared/lab')
  const ok = { total: 3, arp: 1, interna: 1, difusion: 1, fuera: 0, otros: 0, destinosFuera: [], ilegible: false }
  assert.deepEqual(validateNetTrace({ ...ok, extra: '<b>' }), ok, 'sin campos extra')
  assert.equal(validateNetTrace({ ...ok, fuera: -1 }), null)
  assert.equal(validateNetTrace({ ...ok, fuera: 1.5 }), null)
  assert.equal(validateNetTrace({ ...ok, ilegible: 'no' }), null)
  assert.equal(validateNetTrace([]), null)
  assert.deepEqual(validateNetTrace({ ...ok, destinosFuera: ['1.2.3.4:80/tcp\u0007', ...Array(30).fill('x')] })?.destinosFuera.slice(0, 1), ['1.2.3.4:80/tcp'])
  assert.equal(validateNetTrace({ ...ok, destinosFuera: Array(30).fill('x') })?.destinosFuera.length, 20)

  const { MANUAL_POWERSHELL, manualAgentArgs } = await import('../../src/main/lab-vm')
  const { LAB_AGENT_FILE } = await import('../../src/main/lab-agent')
  assert.equal(MANUAL_POWERSHELL, String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`)
  assert.equal(manualAgentArgs().at(-1), 'C:\\lab\\in\\' + LAB_AGENT_FILE)
})
