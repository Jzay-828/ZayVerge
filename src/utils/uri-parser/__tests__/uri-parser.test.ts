import * as yaml from 'js-yaml'
import { describe, expect, it } from 'vitest'

import {
  buildStandaloneProfileYaml,
  mergeProxiesIntoSeqYaml,
  parseProxyLinksInput,
} from '../batch'
import parseUri from '../index'

describe('URI parser fixes & batch import', () => {
  it('parses VLESS Reality with flow, sni, fp, pbk, sid without empty encryption', () => {
    const uri =
      'vless://11111111-2222-3333-4444-555555555555@1.2.3.4:443?encryption=none&flow=xtls-rprx-vision&security=reality&sni=www.microsoft.com&fp=chrome&pbk=PUBKEY123&sid=abcd&type=tcp#My-Reality'
    const proxy = parseUri(uri) as IProxyVlessConfig

    expect(proxy.type).toBe('vless')
    expect(proxy.name).toBe('My-Reality')
    expect(proxy.server).toBe('1.2.3.4')
    expect(proxy.port).toBe(443)
    expect(proxy.tls).toBe(true)
    expect(proxy.servername).toBe('www.microsoft.com')
    expect(proxy.flow).toBe('xtls-rprx-vision')
    expect(proxy['client-fingerprint']).toBe('chrome')
    expect(proxy['reality-opts']).toEqual({
      'public-key': 'PUBKEY123',
      'short-id': 'abcd',
    })
    expect(proxy.encryption).toBeUndefined()
  })

  it('does NOT mark standard VLESS WebSocket as v2ray-http-upgrade', () => {
    const wsUri =
      'vless://11111111-2222-3333-4444-555555555555@example.com:443?security=tls&type=ws&host=cdn.example.com&path=%2Fws#VLESS-WS'
    const wsProxy = parseUri(wsUri) as IProxyVlessConfig
    expect(wsProxy.network).toBe('ws')
    expect(wsProxy['ws-opts']?.path).toBe('/ws')
    expect(wsProxy['ws-opts']?.headers).toEqual({ Host: 'cdn.example.com' })
    expect(wsProxy['ws-opts']?.['v2ray-http-upgrade']).toBeUndefined()

    const huUri =
      'vless://11111111-2222-3333-4444-555555555555@example.com:443?security=tls&type=httpupgrade&path=%2Fhu#VLESS-HU'
    const huProxy = parseUri(huUri) as IProxyVlessConfig
    expect(huProxy.network).toBe('ws')
    expect(huProxy['ws-opts']?.['v2ray-http-upgrade']).toBe(true)
  })

  it('parses VLESS gRPC serviceName parameter', () => {
    const uri =
      'vless://11111111-2222-3333-4444-555555555555@example.com:443?security=tls&type=grpc&serviceName=my-grpc-svc#VLESS-gRPC'
    const proxy = parseUri(uri) as IProxyVlessConfig
    expect(proxy.network).toBe('grpc')
    expect(proxy['grpc-opts']).toEqual({ 'grpc-service-name': 'my-grpc-svc' })
  })

  it('maps Trojan fp to client-fingerprint instead of certificate fingerprint', () => {
    const uri =
      'trojan://secretpass@example.com:443?sni=example.com&fp=chrome&allowInsecure=1&type=grpc&serviceName=tr-svc#Trojan-Node'
    const proxy = parseUri(uri) as IProxyTrojanConfig

    expect(proxy['client-fingerprint']).toBe('chrome')
    expect(proxy.fingerprint).toBeUndefined()
    expect(proxy['skip-cert-verify']).toBe(true)
    expect(proxy['grpc-opts']).toEqual({ 'grpc-service-name': 'tr-svc' })
  })

  it('parses Hysteria2 port hopping (authority & mport) and alpn', () => {
    const uri =
      'hy2://mypw@1.2.3.4:20000-30000/?sni=example.com&alpn=h3,h2&insecure=1&obfs=salamander&obfs-password=obfspw#HY2-Hop'
    const proxy = parseUri(uri) as IProxyHysteria2Config

    expect(proxy.type).toBe('hysteria2')
    expect(proxy.server).toBe('1.2.3.4')
    expect(proxy.port).toBe(20000)
    expect(proxy.ports).toBe('20000-30000')
    expect(proxy.sni).toBe('example.com')
    expect(proxy.alpn).toEqual(['h3', 'h2'])
    expect(proxy['skip-cert-verify']).toBe(true)
    expect(proxy.obfs).toBe('salamander')
    expect(proxy['obfs-password']).toBe('obfspw')
  })

  it('keeps single https subscription URLs out of proxy batch mode and parses multi-line / Base64 links', () => {
    expect(
      parseProxyLinksInput('https://sub.example.com/clash.yaml').isProxyInput,
    ).toBe(false)

    const lines = [
      'vless://11111111-2222-3333-4444-555555555555@1.1.1.1:443?security=reality&sni=a.com&pbk=abc#VPS',
      'hy2://pw@1.1.1.1:8443?sni=a.com#VPS',
    ].join('\n')

    const batch = parseProxyLinksInput(lines)
    expect(batch.isProxyInput).toBe(true)
    expect(batch.proxies).toHaveLength(2)
    expect(batch.proxies.map((p) => p.name)).toEqual(['VPS', 'VPS (2)'])

    const b64 = btoa(lines)
    const fromB64 = parseProxyLinksInput(b64)
    expect(fromB64.isProxyInput).toBe(true)
    expect(fromB64.proxies).toHaveLength(2)

    const standalone = yaml.load(
      buildStandaloneProfileYaml(batch.proxies),
    ) as Record<string, unknown>
    expect(Array.isArray(standalone.proxies)).toBe(true)
    expect(Array.isArray(standalone['proxy-groups'])).toBe(true)
    expect(Array.isArray(standalone.rules)).toBe(true)

    const seqRes = mergeProxiesIntoSeqYaml(
      'prepend: []\nappend: []\ndelete: []\n',
      batch.proxies,
      new Set(['VPS']),
    )
    expect(seqRes.addedNames).toEqual(['VPS (2)', 'VPS (2) (2)'])
  })
})
