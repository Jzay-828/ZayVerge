import {
  decodeAndTrim,
  normalizeHost,
  parseBoolOrPresence,
  parsePortOrDefault,
  parseQueryStringNormalized,
  safeDecodeURIComponent,
  splitOnce,
  stripUriScheme,
} from './helpers'

function parseHysteria2Authority(authority: string): {
  passwordRaw: string
  server: string
  port: number
  ports?: string
} {
  const atIdx = authority.lastIndexOf('@')
  if (atIdx === -1) {
    throw new Error('Invalid hysteria2 uri')
  }
  const passwordRaw = authority.slice(0, atIdx)
  if (!passwordRaw.trim()) {
    throw new Error('Invalid hysteria2 uri')
  }

  const hostPort = authority.slice(atIdx + 1)
  let serverRaw: string
  let portSpec: string | undefined

  if (hostPort.startsWith('[')) {
    const closeIdx = hostPort.indexOf(']')
    if (closeIdx === -1) {
      throw new Error('Invalid hysteria2 uri')
    }
    serverRaw = hostPort.slice(0, closeIdx + 1)
    const rest = hostPort.slice(closeIdx + 1)
    if (rest.startsWith(':')) {
      portSpec = rest.slice(1)
    }
  } else {
    const colonIdx = hostPort.lastIndexOf(':')
    if (colonIdx !== -1) {
      serverRaw = hostPort.slice(0, colonIdx)
      portSpec = hostPort.slice(colonIdx + 1)
    } else {
      serverRaw = hostPort
    }
  }

  const server = normalizeHost(serverRaw.trim())
  if (!server) {
    throw new Error('Invalid hysteria2 uri')
  }

  const cleanedSpec = portSpec?.trim()
  if (cleanedSpec && /[-,/]/.test(cleanedSpec)) {
    const firstPortMatch = /^(\d+)/.exec(cleanedSpec)
    const primaryPort = parsePortOrDefault(firstPortMatch?.[1], 443)
    return {
      passwordRaw,
      server,
      port: primaryPort,
      ports: cleanedSpec.replace(/\//g, ','),
    }
  }

  return {
    passwordRaw,
    server,
    port: parsePortOrDefault(cleanedSpec, 443),
  }
}

export function URI_Hysteria2(line: string): IProxyHysteria2Config {
  const afterScheme = stripUriScheme(
    line,
    ['hysteria2', 'hy2'],
    'Invalid hysteria2 uri',
  )
  if (!afterScheme) {
    throw new Error('Invalid hysteria2 uri')
  }

  const [beforeHash, nameRaw] = splitOnce(afterScheme, '#')
  const [authorityAndPath, addons] = splitOnce(beforeHash, '?')
  const authority = authorityAndPath.replace(/\/+$/, '')

  const { passwordRaw, server, port: portNum, ports: authorityPorts } =
    parseHysteria2Authority(authority)
  const password = safeDecodeURIComponent(passwordRaw) ?? passwordRaw

  const decodedName = decodeAndTrim(nameRaw)
  const name = decodedName ?? `Hysteria2 ${server}:${portNum}`

  const proxy: IProxyHysteria2Config = {
    type: 'hysteria2',
    name,
    server,
    port: portNum,
    password,
  }

  const params = parseQueryStringNormalized(addons)

  if (params.sni || params.peer) {
    proxy.sni = params.sni || params.peer
  }
  if (params.obfs && params.obfs !== 'none') {
    proxy.obfs = params.obfs
  }

  const mport = params.mport || params.ports || authorityPorts
  if (mport) {
    proxy.ports = mport
  }
  if (params['obfs-password']) {
    proxy['obfs-password'] = params['obfs-password']
  }
  if (params.alpn) {
    const alpn = params.alpn
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    if (alpn.length > 0) {
      proxy.alpn = alpn
    }
  }
  if (Object.prototype.hasOwnProperty.call(params, 'insecure')) {
    proxy['skip-cert-verify'] = parseBoolOrPresence(params.insecure)
  } else if (Object.prototype.hasOwnProperty.call(params, 'allowInsecure')) {
    proxy['skip-cert-verify'] = parseBoolOrPresence(params.allowInsecure)
  } else if (Object.prototype.hasOwnProperty.call(params, 'skip-cert-verify')) {
    proxy['skip-cert-verify'] = parseBoolOrPresence(params['skip-cert-verify'])
  }
  if (Object.prototype.hasOwnProperty.call(params, 'fastopen')) {
    proxy.tfo = parseBoolOrPresence(params.fastopen)
  }
  const pin = params.pinSHA256 ?? params.pinsha256 ?? params.fingerprint
  if (pin) {
    proxy.fingerprint = pin
  }
  if (params.up || params.upmbps) {
    proxy.up = params.up || params.upmbps
  }
  if (params.down || params.downmbps) {
    proxy.down = params.down || params.downmbps
  }

  return proxy
}
