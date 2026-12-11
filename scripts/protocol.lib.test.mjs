import { describe, expect, it } from 'vitest'
import { readTable, renderGenerated, renderProtocolJson, resolveProtocol } from './protocol.lib.mjs'

const table = [
  { name: 'sdk.events.v1', minor: 3, status: 'PACKAGE_STATUS_SERVED' },
  { name: 'sdk.profiles.v1', minor: 2, status: 'PACKAGE_STATUS_DEPRECATED' },
  { name: 'sdk.recordings.v1', minor: 1, status: 'PACKAGE_STATUS_SERVED' },
  { name: 'shared.campaigns.v1', minor: 1, status: 'PACKAGE_STATUS_REMOVED' },
]

describe('resolveProtocol', () => {
  it('copies each package minor from the table', () => {
    const resolved = resolveProtocol(table, {
      format: 1,
      requires: { 'sdk.events.v1': 1, 'sdk.profiles.v1': 9 },
      optional: { 'sdk.recordings.v1': 0 },
    })
    expect(resolved).toEqual({
      format: 1,
      requires: { 'sdk.events.v1': 3, 'sdk.profiles.v1': 2 },
      optional: { 'sdk.recordings.v1': 1 },
    })
  })

  it('sorts the package names', () => {
    const resolved = resolveProtocol(table, { format: 1, requires: { 'sdk.profiles.v1': 1, 'sdk.events.v1': 1 } })
    expect(Object.keys(resolved.requires)).toEqual(['sdk.events.v1', 'sdk.profiles.v1'])
  })

  it('reads a missing optional as empty', () => {
    expect(resolveProtocol(table, { format: 1, requires: { 'sdk.events.v1': 1 } }).optional).toEqual({})
  })

  it('throws naming a package the table lacks', () => {
    expect(() => resolveProtocol(table, { format: 1, requires: { 'sdk.nope.v1': 1 } })).toThrow(/sdk\.nope\.v1/)
  })

  it('throws when the table marks a package removed', () => {
    expect(() => resolveProtocol(table, { format: 1, requires: {}, optional: { 'shared.campaigns.v1': 1 } })).toThrow(
      /shared\.campaigns\.v1.*removed/,
    )
  })

  it.each([
    ['no minor', { name: 'sdk.events.v1', status: 'PACKAGE_STATUS_SERVED' }],
    ['minor 0', { name: 'sdk.events.v1', minor: 0, status: 'PACKAGE_STATUS_SERVED' }],
  ])('throws when the table gives a package %s, since every package starts at minor 1', (found, entry) => {
    expect(() => resolveProtocol([entry], { format: 1, requires: { 'sdk.events.v1': 1 } })).toThrow(
      `sdk.events.v1 has ${found} in`,
    )
  })

  it('throws on a format other than 1', () => {
    expect(() => resolveProtocol(table, { format: 2, requires: {} })).toThrow(/format 2/)
  })
})

describe('readTable', () => {
  it('reads the packages option of table.proto from a buf JSON image', () => {
    const image = {
      file: [
        { name: 'buf/validate/validate.proto', options: {} },
        { name: 'public/protocol/v1/table.proto', options: { '[public.protocol.v1.packages]': table } },
      ],
    }
    expect(readTable(image)).toEqual(table)
  })

  it('throws when the image has no table', () => {
    expect(() => readTable({ file: [{ name: 'public/protocol/v1/protocol.proto' }] })).toThrow(/table\.proto/)
  })
})

describe('renderProtocolJson', () => {
  it('writes two-space JSON with a trailing newline, the layout biome keeps', () => {
    const json = renderProtocolJson({ format: 1, requires: { 'sdk.events.v1': 1, 'sdk.profiles.v1': 1 }, optional: {} })
    expect(json).toBe(
      '{\n  "format": 1,\n  "requires": {\n    "sdk.events.v1": 1,\n    "sdk.profiles.v1": 1\n  },\n  "optional": {}\n}\n',
    )
  })
})

describe('renderGenerated', () => {
  it('exports REQUIRES as a const object and no OPTIONAL when none is listed', () => {
    const source = renderGenerated({ format: 1, requires: { 'sdk.events.v1': 1, 'sdk.profiles.v1': 1 }, optional: {} })
    expect(source).toContain("export const REQUIRES = { 'sdk.events.v1': 1, 'sdk.profiles.v1': 1 } as const\n")
    expect(source).not.toContain('OPTIONAL')
    expect(source).toMatch(/^[\x00-\x7f]*$/)
  })

  it('exports OPTIONAL once the protocol lists an optional package', () => {
    const source = renderGenerated({
      format: 1,
      requires: { 'sdk.events.v1': 1 },
      optional: { 'sdk.recordings.v1': 1 },
    })
    expect(source).toContain("export const OPTIONAL = { 'sdk.recordings.v1': 1 } as const\n")
  })
})
