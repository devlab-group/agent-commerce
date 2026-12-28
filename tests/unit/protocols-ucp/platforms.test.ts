import { describe, expect, it } from 'vitest';
import { isCommerceError } from '../../../src/core';
import { createPlatformCheck, type UcpPlatform } from '../../../src/protocols/ucp/platforms';

const GATEWAY = 'https://shop.example';
const GOOGLE: UcpPlatform = {
  id: 'google',
  apiKey: 'google-key-1',
  profiles: ['https://ucp.goog/.well-known/ucp.json', 'https://ucp.goog/profiles/ucp.json'],
};
const OTHER: UcpPlatform = {
  id: 'other',
  apiKey: 'other-key-2',
  profiles: ['https://platform.example/profile'],
};
const agent = (url: string) => `profile="${url}"`;

const check = createPlatformCheck([GOOGLE, OTHER], GATEWAY);

describe('the API key', () => {
  it.each([
    ['Authorization: Bearer', { authorization: 'Bearer other-key-2' }],
    ['a lowercase scheme', { authorization: 'bearer other-key-2' }],
    ['X-API-Key', { 'x-api-key': 'other-key-2' }],
    ['the same key in both', { authorization: 'Bearer other-key-2', 'x-api-key': 'other-key-2' }],
    ['X-API-Key beside another scheme', { authorization: 'Basic abc', 'x-api-key': 'other-key-2' }],
  ])('identifies the platform through %s', (_case, headers) => {
    expect(check({ ...headers, 'ucp-agent': agent('https://platform.example/profile') })).toEqual({
      ok: true,
      platformId: 'other',
      profileUrl: 'https://platform.example/profile',
      identityUrl: 'https://platform.example/profile',
    });
  });

  it.each([
    ['is missing', {}],
    ['is unknown', { 'x-api-key': 'nobody' }],
    ['is a prefix of a real one', { 'x-api-key': 'other-key-' }],
    ['differs in case', { authorization: 'Bearer OTHER-KEY-2' }],
    ['is empty', { authorization: 'Bearer ', 'x-api-key': '' }],
    ['uses another scheme', { authorization: 'Basic other-key-2' }],
    ['is repeated', { 'x-api-key': 'other-key-2, other-key-2' }],
    ['names two platforms', { authorization: 'Bearer google-key-1', 'x-api-key': 'other-key-2' }],
    ['has a wrong twin', { authorization: 'Bearer nobody', 'x-api-key': 'other-key-2' }],
  ])('answers 401 with a challenge when it %s', (_case, headers) => {
    expect(check({ ...headers, 'ucp-agent': agent('https://platform.example/profile') })).toEqual({
      ok: false,
      status: 401,
      body: { code: 'unauthorized', content: expect.any(String) },
      headers: { 'www-authenticate': 'Bearer realm="ucp"' },
    });
  });

  it('is checked before UCP-Agent, which an unknown caller learns nothing about', () => {
    expect(check({ 'ucp-agent': 'nonsense' })).toMatchObject({ status: 401 });
  });

  it('refuses everyone when no platform is configured', () => {
    expect(createPlatformCheck([], GATEWAY)({ 'x-api-key': 'any' })).toMatchObject({ status: 401 });
  });
});

describe('the profile in UCP-Agent', () => {
  const google = (header: string | undefined) =>
    check({
      'x-api-key': 'google-key-1',
      ...(header === undefined ? {} : { 'ucp-agent': header }),
    });

  it('may be any registered one, while the merchant always sees the first', () => {
    expect(google(agent('https://ucp.goog/profiles/ucp.json'))).toEqual({
      ok: true,
      platformId: 'google',
      profileUrl: 'https://ucp.goog/profiles/ucp.json',
      identityUrl: 'https://ucp.goog/.well-known/ucp.json',
    });
  });

  it.each([
    ["another platform's", 'https://platform.example/profile'],
    ['unregistered', 'https://evil.example/profile'],
    ['on a registered host at another path', 'https://ucp.goog/other.json'],
    ['a registered one with a query', 'https://ucp.goog/profiles/ucp.json?x=1'],
    ['a registered one with credentials', 'https://me@ucp.goog/profiles/ucp.json'],
  ])('is refused with 403 when it is %s, without repeating it', (_case, url) => {
    const refusal = google(agent(url));

    expect(refusal).toEqual({
      ok: false,
      status: 403,
      body: { code: 'profile_not_trusted', content: expect.any(String) },
    });
    expect(JSON.stringify(refusal)).not.toContain(url);
  });

  it.each([
    ['no header', undefined],
    ['an empty header', ''],
    ['no profile member', 'version="2026-04-08"'],
    ['an unquoted URL', 'profile=https://ucp.goog/profiles/ucp.json'],
    ['a relative URL', agent('/profiles/ucp.json')],
    ['plain HTTP', agent('http://ucp.goog/profiles/ucp.json')],
    ['another scheme', agent('file:///etc/passwd')],
    ['a member whose name only ends in profile', 'x-profile="https://ucp.goog/profiles/ucp.json"'],
  ])('answers 400 to %s', (_case, header) => {
    expect(google(header)).toEqual({
      ok: false,
      status: 400,
      body: { code: 'invalid_profile_url', content: expect.any(String) },
    });
  });

  // In an RFC 8941 dictionary, commas separate members and semicolons introduce
  // parameters. If a key appears twice, the last value wins.
  it.each([
    ['after another member', 'a=1, profile="https://ucp.goog/profiles/ucp.json"'],
    ['with a parameter', 'profile="https://ucp.goog/profiles/ucp.json";v=1, b'],
    [
      'given twice',
      'profile="https://evil.example/", profile="https://ucp.goog/profiles/ucp.json"',
    ],
    ['in another spelling of the URL', agent('HTTPS://UCP.GOOG:443/profiles/ucp.json')],
  ])('is read %s', (_case, header) => {
    expect(google(header)).toMatchObject({
      ok: true,
      profileUrl: 'https://ucp.goog/profiles/ucp.json',
    });
  });

  it('does not let a quoted value in another member stand in for it', () => {
    expect(google('note="a, profile=\\"https://ucp.goog/profiles/ucp.json\\""')).toMatchObject({
      status: 400,
    });
  });
});

describe('the configured platforms', () => {
  const problem = (platforms: readonly UcpPlatform[], publicBaseUrl = GATEWAY): unknown => {
    try {
      createPlatformCheck(platforms, publicBaseUrl);
    } catch (error) {
      if (!isCommerceError(error) || error.code !== 'CONFIG_INVALID') throw error;
      // Startup errors can appear in logs, so they must never include API keys
      for (const { apiKey } of platforms) {
        if (apiKey !== '') expect(error.message).not.toContain(apiKey);
      }
      return error.details?.['path'];
    }
    return undefined;
  };

  it.each<[string, readonly UcpPlatform[], string]>([
    ['an empty id', [{ ...GOOGLE, id: '' }], 'platforms[0].id'],
    ['an id with a separator', [{ ...GOOGLE, id: 'a:b' }], 'platforms[0].id'],
    ['one id twice', [GOOGLE, { ...OTHER, id: 'google' }], 'platforms[1].id'],
    ['an empty key', [{ ...GOOGLE, apiKey: '' }], 'platforms[0].apiKey'],
    ['a key with a line break', [{ ...GOOGLE, apiKey: 'secret\n' }], 'platforms[0].apiKey'],
    ['one key twice', [GOOGLE, { ...OTHER, apiKey: 'google-key-1' }], 'platforms[1].apiKey'],
    ['no profile', [{ ...GOOGLE, profiles: [] }], 'platforms[0].profiles'],
    ['text for a URL', [{ ...GOOGLE, profiles: ['ucp.goog'] }], 'platforms[0].profiles[0]'],
    [
      'plain HTTP',
      [{ ...GOOGLE, profiles: ['https://ucp.goog/a', 'http://ucp.goog/b'] }],
      'platforms[0].profiles[1]',
    ],
    [
      'HTTP on loopback for a public gateway',
      [{ ...GOOGLE, profiles: ['http://localhost:8285/agent.json'] }],
      'platforms[0].profiles[0]',
    ],
    [
      'credentials in the URL',
      [{ ...GOOGLE, profiles: ['https://u:p@ucp.goog/'] }],
      'platforms[0].profiles[0]',
    ],
    [
      'a fragment in the URL',
      [{ ...GOOGLE, profiles: ['https://ucp.goog/#a'] }],
      'platforms[0].profiles[0]',
    ],
    [
      'one profile for two platforms, spelled differently',
      [OTHER, { ...GOOGLE, profiles: ['https://PLATFORM.example:443/profile'] }],
      'platforms[1].profiles[0]',
    ],
  ])('refuse %s', (_case, platforms, path) => {
    expect(problem(platforms)).toBe(path);
  });

  it('may use HTTP on loopback when the gateway itself is on loopback', () => {
    const local = { ...GOOGLE, profiles: ['http://localhost:8285/agent.json'] };

    expect(problem([local], 'http://127.0.0.1:8080')).toBeUndefined();
    expect(
      problem([{ ...local, profiles: ['http://10.0.0.5/agent.json'] }], 'http://localhost'),
    ).toBe('platforms[0].profiles[0]');
    expect(
      createPlatformCheck(
        [local],
        'http://localhost:8080',
      )({
        'x-api-key': 'google-key-1',
        'ucp-agent': agent('http://localhost:8285/agent.json'),
      }),
    ).toMatchObject({ ok: true });
  });
});
