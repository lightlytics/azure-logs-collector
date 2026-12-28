const axios = require('axios')

jest.mock('axios')

const newClient = env => {
  let client
  const saved = { ...process.env }
  delete process.env.SOURCE_ID
  Object.assign(process.env, env)
  try {
    jest.isolateModules(() => {
      const { RestClient } = require('./restClient')
      client = new RestClient({ apiPath: 'collection/flowlogs' })
    })
  } finally {
    process.env = saved
  }
  return client
}

const sentHeaders = () => axios.create.mock.calls.at(-1)[0].headers

describe('RestClient headers', () => {
  beforeEach(() => {
    axios.create.mockReset()
    axios.create.mockReturnValue({ post: jest.fn() })
  })

  test.each([
    ['unset', {}],
    ['empty', { SOURCE_ID: '' }],
  ])('sends the token and no source ID when SOURCE_ID is %s', (_, env) => {
    newClient({ API_URL: 'https://example.com', API_TOKEN: 'token', ...env })

    expect(sentHeaders()['X-Lightlytics-Token']).toBe('token')
    expect(sentHeaders()).not.toHaveProperty('X-Stream-Source-Id')
  })

  test('sends SOURCE_ID as X-Stream-Source-Id', () => {
    newClient({
      API_URL: 'https://example.com',
      API_TOKEN: 'token',
      SOURCE_ID: '6b7f2a9c0d1e2f3a4b5c6d7e',
    })

    expect(sentHeaders()['X-Stream-Source-Id']).toBe('6b7f2a9c0d1e2f3a4b5c6d7e')
    expect(sentHeaders()['X-Lightlytics-Token']).toBe('token')
  })

  test('trims the source ID, so a trailing newline does not break every request', () => {
    newClient({
      API_URL: 'https://example.com',
      API_TOKEN: 'token',
      SOURCE_ID: '6b7f2a9c0d1e2f3a4b5c6d7e\n',
    })

    expect(sentHeaders()['X-Stream-Source-Id']).toBe('6b7f2a9c0d1e2f3a4b5c6d7e')
  })
})
