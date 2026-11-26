// Banco de pruebas, L4 (docs/_experiments/banco-de-pruebas/L4.md): internet simulado. La PC graba lo que sale de la
// placa de la VM (VBoxManage controlvm nictrace1) y lo resume aca, SIN herramientas externas: si la muestra hubiera
// mandado un paquete a una direccion de afuera de la red simulada, aparece en `fuera`. La red interna de VirtualBox no
// tiene a nadie mas (ni DHCP ni otras VMs), asi que lo que queda en ella no llega a ningun lado; FakeNet-NG contesta
// adentro de la VM sin que el paquete toque la placa.
//
// Formato: pcap clasico (el que escribe VirtualBox): cabecera global de 24 bytes (magic, version, ..., linktype) y por
// cada paquete una cabecera de 16 bytes (segundos, micro/nanosegundos, largo guardado, largo original) y los bytes.

// LabNetTrace (src/shared/lab.ts): total; arp (la VM preguntando por su puerta, que no existe); interna (IPv4 unicast a
// la red simulada, IPv6 de enlace local); difusion (difusion o multicast: no salen de la red interna); fuera (unicast a
// una direccion de AFUERA: tiene que dar 0); otros; destinosFuera (hasta 20, ip:puerto/protocolo); ilegible (captura
// cortada o que no es pcap: no prueba nada).
import type { LabNetTrace } from '../shared/lab'
export type { LabNetTrace }

const MAX_DESTINOS = 20

function ipv4(b: Buffer, at: number): string {
  return `${b[at]}.${b[at + 1]}.${b[at + 2]}.${b[at + 3]}`
}

function ipv6(b: Buffer, at: number): string {
  const parts: string[] = []
  for (let i = 0; i < 16; i += 2) parts.push(b.readUInt16BE(at + i).toString(16))
  return parts.join(':')
}

/** Resume una captura pcap de la placa de la VM. `subnet` = los tres primeros octetos de la red simulada. */
export function summarizePcap(pcap: Buffer, subnet = '10.66.0'): LabNetTrace {
  const out: LabNetTrace = { total: 0, arp: 0, interna: 0, difusion: 0, fuera: 0, otros: 0, destinosFuera: [], ilegible: false }
  if (pcap.length < 24) return { ...out, ilegible: true }
  const magicLE = pcap.readUInt32LE(0)
  let le: boolean
  if (magicLE === 0xa1b2c3d4 || magicLE === 0xa1b23c4d) le = true
  else if (pcap.readUInt32BE(0) === 0xa1b2c3d4 || pcap.readUInt32BE(0) === 0xa1b23c4d) le = false
  else return { ...out, ilegible: true }
  const u32 = (at: number): number => (le ? pcap.readUInt32LE(at) : pcap.readUInt32BE(at))
  if (u32(20) !== 1) return { ...out, ilegible: true } // solo Ethernet
  const prefix = subnet.split('.').map(Number)
  const add = (destino: string): void => {
    out.fuera++
    if (out.destinosFuera.length < MAX_DESTINOS && !out.destinosFuera.includes(destino)) out.destinosFuera.push(destino)
  }
  let at = 24
  while (at < pcap.length) {
    if (at + 16 > pcap.length) { out.ilegible = true; break }
    const incl = u32(at + 8)
    const start = at + 16
    if (start + incl > pcap.length || incl > 262_144) { out.ilegible = true; break }
    const frame = pcap.subarray(start, start + incl)
    at = start + incl
    out.total++
    if (frame.length < 14) { out.otros++; continue }
    let type = frame.readUInt16BE(12)
    let l3 = 14
    if (type === 0x8100 && frame.length >= 18) { type = frame.readUInt16BE(16); l3 = 18 } // VLAN
    if (type === 0x0806) { out.arp++; continue }
    if (type === 0x0800 && frame.length >= l3 + 20) {
      const proto = frame[l3 + 9]
      const ihl = (frame[l3] & 0x0f) * 4
      const d = [frame[l3 + 16], frame[l3 + 17], frame[l3 + 18], frame[l3 + 19]]
      const broadcast = d.every(x => x === 255) || (d[0] === prefix[0] && d[1] === prefix[1] && d[2] === prefix[2] && d[3] === 255)
      if (broadcast || (d[0] >= 224 && d[0] <= 239)) { out.difusion++; continue }
      if (d[0] === prefix[0] && d[1] === prefix[1] && d[2] === prefix[2]) { out.interna++; continue }
      const port = (proto === 6 || proto === 17) && frame.length >= l3 + ihl + 4 ? `:${frame.readUInt16BE(l3 + ihl + 2)}` : ''
      add(`${ipv4(frame, l3 + 16)}${port}/${proto === 6 ? 'tcp' : proto === 17 ? 'udp' : proto === 1 ? 'icmp' : String(proto)}`)
      continue
    }
    if (type === 0x86dd && frame.length >= l3 + 40) {
      const first = frame[l3 + 24]
      const second = frame[l3 + 25]
      // ff00::/8 multicast, fe80::/10 enlace local: no salen de la red interna.
      if (first === 0xff) { out.difusion++; continue }
      if (first === 0xfe && (second & 0xc0) === 0x80) { out.interna++; continue }
      add(`[${ipv6(frame, l3 + 24)}]/ipv6`)
      continue
    }
    out.otros++
  }
  return out
}
