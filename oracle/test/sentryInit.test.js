'use strict';

const { expect } = require('chai');
const { scrubSensitiveData, scrubbedEvent, redactedStandIn, sentryReleaseFor } = require('../src/sentryInit');

describe('sentryInit', () => {
  describe('sentryReleaseFor', () => {
    const COMMIT = 'abcdef0123456789abcdef0123456789abcdef01';

    it('names the release after a full commit id', () => {
      expect(sentryReleaseFor(COMMIT)).to.equal(`tokenized-ai-agent-oracle@${COMMIT}`);
    });

    it('reads the commit without the space around it', () => {
      expect(sentryReleaseFor(` ${COMMIT}\n`)).to.equal(`tokenized-ai-agent-oracle@${COMMIT}`);
    });

    for (const [label, value] of [
      ['undefined', undefined],
      ['empty', ''],
      ['spaces', '   '],
      ['a short id', COMMIT.slice(0, 7)],
      ['41 characters', `${COMMIT}0`],
      ['upper case', COMMIT.toUpperCase()],
      ['not hex', 'g'.repeat(40)],
      ['two ids', `${COMMIT} ${COMMIT}`],
      ['a number', 42],
    ]) {
      it(`names none for ${label}`, () => {
        expect(sentryReleaseFor(value)).to.equal(undefined);
      });
    }
  });

  describe('scrubSensitiveData', () => {
    it('redacts top-level sensitive keys', () => {
      const result = scrubSensitiveData({ privateKey: 'secret', message: 'ok' });
      expect(result.privateKey).to.equal('[REDACTED]');
      expect(result.message).to.equal('ok');
    });

    it('redacts all 7 sensitive key patterns', () => {
      const input = {
        AI_AGENT_PRIVATE_KEY: 'a',
        AUTONOMYS_MNEMONIC: 'b',
        IRYS_KEY: 'c',
        privateKey: 'd',
        mnemonic: 'e',
        encryptedPayload: 'f',
        roflEncryptedKey: 'g',
        safe: 'h',
      };
      const result = scrubSensitiveData(input);
      expect(result.AI_AGENT_PRIVATE_KEY).to.equal('[REDACTED]');
      expect(result.AUTONOMYS_MNEMONIC).to.equal('[REDACTED]');
      expect(result.IRYS_KEY).to.equal('[REDACTED]');
      expect(result.privateKey).to.equal('[REDACTED]');
      expect(result.mnemonic).to.equal('[REDACTED]');
      expect(result.encryptedPayload).to.equal('[REDACTED]');
      expect(result.roflEncryptedKey).to.equal('[REDACTED]');
      expect(result.safe).to.equal('h');
    });

    it('redacts sensitive keys nested inside objects', () => {
      const result = scrubSensitiveData({ context: { user: { privateKey: 'secret' } } });
      expect(result.context.user.privateKey).to.equal('[REDACTED]');
    });

    it('redacts sensitive keys inside arrays of objects', () => {
      const result = scrubSensitiveData({ items: [{ mnemonic: 'secret' }, { safe: 'value' }] });
      expect(result.items[0].mnemonic).to.equal('[REDACTED]');
      expect(result.items[1].safe).to.equal('value');
    });

    it('does not mutate the original object', () => {
      const original = { privateKey: 'secret' };
      scrubSensitiveData(original);
      expect(original.privateKey).to.equal('secret');
    });

    it('matches keys by substring (e.g. myPrivateKey)', () => {
      const result = scrubSensitiveData({ myPrivateKey: 'secret', walletPrivateKey: 'also-secret' });
      expect(result.myPrivateKey).to.equal('[REDACTED]');
      expect(result.walletPrivateKey).to.equal('[REDACTED]');
    });

    it('removes the address of a request from text at any depth', () => {
      const result = scrubSensitiveData({
        message: 'GET https://rpc.example/v2/not-a-real-key failed',
        exception: { values: [{ value: 'missing response (url="https://rpc.example/v2/not-a-real-key")' }] },
        breadcrumbs: [{ data: { url: 'https://rpc.example/v2/not-a-real-key', status_code: 503 } }],
      });

      expect(JSON.stringify(result)).to.not.include('rpc.example');
      expect(result.message).to.equal('GET [address removed] failed');
      expect(result.breadcrumbs[0].data.status_code).to.equal(503);
    });

    it('returns non-object values unchanged', () => {
      expect(scrubSensitiveData(null)).to.equal(null);
      expect(scrubSensitiveData('string')).to.equal('string');
      expect(scrubSensitiveData(42)).to.equal(42);
    });

    it('handles empty objects and arrays without throwing', () => {
      expect(scrubSensitiveData({})).to.deep.equal({});
      expect(scrubSensitiveData([])).to.deep.equal([]);
    });
  });

  describe('a Proxy whose descriptor trap throws', () => {
    // The last Proxy hook that ran outside a guard. It fires before the getter, so an unguarded
    // throw here unwound the whole scrub and cost the entire event — the opposite of the
    // per-field degradation the scrubber is built for.
    function hostile() {
      return new Proxy(
        { a: 1 },
        {
          getOwnPropertyDescriptor() {
            throw new Error('descriptor trap');
          },
        },
      );
    }

    it('degrades the hostile field rather than the whole event', () => {
      const result = scrubSensitiveData({ safe: 'kept', payload: hostile() });

      expect(result.safe).to.equal('kept');
      expect(result.payload.a).to.equal('[UNREADABLE]');
    });

    it('does not throw out of the scrubber at any depth', () => {
      expect(() => scrubSensitiveData({ a: { b: { c: hostile() } } })).to.not.throw();
    });
  });

  describe('scrubbedEvent', () => {
    const event = () => ({
      exception: {
        values: [
          { type: 'Error', value: 'connect ECONNREFUSED 192.0.2.10:5432\nparams: x' },
          { type: 'AI_APICallError', value: 'user said: sell it all' },
          { type: 'Error' },
        ],
      },
      tags: { site: 'cursor_read_failed' },
    });

    it("describes each exception's message, and a model provider's error by its type", () => {
      const values = scrubbedEvent(event()).exception.values;

      expect(values[0].value).to.equal('connect ECONNREFUSED [peer removed]');
      expect(values[1].value).to.equal('AI_APICallError');
      expect(values[2]).to.deep.equal({ type: 'Error' });
    });

    it('keeps the rest of the event and does not change the one it is given', () => {
      const original = event();

      const scrubbed = scrubbedEvent(original);

      expect(scrubbed.tags).to.deep.equal({ site: 'cursor_read_failed' });
      expect(original.exception.values[0].value).to.include('192.0.2.10');
    });

    it('gives back an event with no exception as the scrubber does', () => {
      expect(scrubbedEvent({ message: 'x' })).to.deep.equal({ message: 'x' });
    });
  });

  describe('redactedStandIn', () => {
    // The scrubber is written not to throw, and with the descriptor trap guarded there is no
    // input that makes it. This is the last line of defence behind that, so it is exercised
    // directly rather than through an input that can no longer reach it.
    function capture(error) {
      const savedError = console.error;
      const logged = [];
      console.error = (...args) => logged.push(args);

      try {
        return { result: redactedStandIn({ event_id: 'e1', timestamp: 1 }, error), logged };
      } finally {
        console.error = savedError;
      }
    }

    it('logs the frames without the message, which can carry the secret', () => {
      const secret = 'MNEMONIC-abandon-abandon-ability';
      const { logged } = capture(new Error(`context dump: ${secret}`));

      expect(logged).to.have.lengthOf(1);
      const [, errorName, frames] = logged[0];
      expect(errorName).to.equal('Error');
      expect(frames).to.match(/^\s*at /, 'expected frames, starting past the message line');
      expect(JSON.stringify(logged)).to.not.include(secret);
    });

    it('returns a stand-in carrying no part of the original event', () => {
      const { result } = capture(new Error('whatever'));

      expect(result.event_id).to.equal('e1');
      expect(result.message).to.include('withheld');
      expect(result).to.not.have.property('extra');
    });
  });

  describe('initSentry', () => {
    const sinon = require('sinon');
    const proxyquire = require('proxyquire');

    const initWith = () => {
      const sentry = {
        init: sinon.stub(),
        onUnhandledRejectionIntegration: sinon.stub().callsFake((options) => ({
          name: 'OnUnhandledRejection',
          options,
        })),
      };
      const previous = process.env.SENTRY_DSN;
      process.env.SENTRY_DSN = 'https://public@sentry.example/1';
      const log = sinon.stub(console, 'log');
      const warn = sinon.stub(console, 'warn');
      try {
        proxyquire('../src/sentryInit', { '@sentry/node': sentry }).initSentry();
      } finally {
        log.restore();
        warn.restore();
        if (previous === undefined) delete process.env.SENTRY_DSN;
        else process.env.SENTRY_DSN = previous;
      }
      return sentry.init.firstCall.args[0];
    };

    it('tells Sentry not to print an unhandled rejection itself', () => {
      // Sentry's default prints the rejection's stack as it is; the process's own handler
      // prints the described error.
      const options = initWith();

      const integration = options.integrations.find((i) => i.name === 'OnUnhandledRejection');
      expect(integration.options).to.deep.equal({ mode: 'none' });
    });

    it('tells the http integration to record no request the oracle serves', () => {
      const httpIntegration = sinon.stub().callsFake((options) => ({ name: 'Http', options }));
      const sentry = {
        init: sinon.stub(),
        httpIntegration,
        nativeNodeFetchIntegration: sinon.stub().returns({ name: 'NodeFetch' }),
        onUnhandledRejectionIntegration: sinon.stub().returns({ name: 'OnUnhandledRejection' }),
      };
      const previous = process.env.SENTRY_DSN;
      process.env.SENTRY_DSN = 'https://public@sentry.example/1';
      const log = sinon.stub(console, 'log');
      const warn = sinon.stub(console, 'warn');
      try {
        proxyquire('../src/sentryInit', { '@sentry/node': sentry }).initSentry();
      } finally {
        log.restore();
        warn.restore();
        if (previous === undefined) delete process.env.SENTRY_DSN;
        else process.env.SENTRY_DSN = previous;
      }

      const [options] = httpIntegration.firstCall.args;
      expect(options.ignoreIncomingRequests, 'ignoreIncomingRequests').to.be.a('function');
      for (const urlPath of ['/stream/123', '/', '/health']) {
        expect(options.ignoreIncomingRequests(urlPath, {}), urlPath).to.equal(true);
      }
    });

    it('redacts a stream proof header by name', () => {
      const scrubbed = scrubSensitiveData({
        'x-senseai-stream-proof': 'not-a-real-proof',
        'http.request.header.x_senseai_stream_proof': ['not-a-real-proof'],
      });
      expect(JSON.stringify(scrubbed)).to.not.include('not-a-real-proof');
    });

    describe('the release', () => {
      const COMMIT = '0123456789abcdef0123456789abcdef01234567';

      // Runs initSentry with ORACLE_COMMIT set to `commit` (unset when undefined) and returns the
      // options Sentry.init was given and every line written to the console.
      const initWithCommit = (commit) => {
        const sentry = {
          init: sinon.stub(),
          onUnhandledRejectionIntegration: sinon.stub().returns({ name: 'OnUnhandledRejection' }),
        };
        const saved = { dsn: process.env.SENTRY_DSN, commit: process.env.ORACLE_COMMIT };
        process.env.SENTRY_DSN = 'https://public@sentry.example/1';
        if (commit === undefined) delete process.env.ORACLE_COMMIT;
        else process.env.ORACLE_COMMIT = commit;
        const lines = [];
        const record = (...args) => lines.push(args.join(' '));
        const stubs = ['log', 'warn', 'error', 'info'].map((m) => sinon.stub(console, m).callsFake(record));
        try {
          proxyquire('../src/sentryInit', { '@sentry/node': sentry }).initSentry();
        } finally {
          stubs.forEach((s) => s.restore());
          for (const [name, value] of [['SENTRY_DSN', saved.dsn], ['ORACLE_COMMIT', saved.commit]]) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
          }
        }
        return { options: sentry.init.firstCall.args[0], lines };
      };

      it('names the release after the commit the image was built from', () => {
        const { options, lines } = initWithCommit(COMMIT);

        expect(options.release).to.equal(`tokenized-ai-agent-oracle@${COMMIT}`);
        expect(lines.join('\n')).to.not.include('no release');
      });

      for (const [label, commit] of [
        ['unset', undefined],
        ['empty', ''],
        ['short', COMMIT.slice(0, 12)],
        ['upper case', COMMIT.toUpperCase()],
        ['not hex', 'z'.repeat(40)],
      ]) {
        it(`names no release, and says so once, when the commit is ${label}`, () => {
          const { options, lines } = initWithCommit(commit);

          // An explicit empty release, never none: given none, the SDK looks one up itself
          // (SENTRY_RELEASE, GITHUB_SHA and others), and Sentry would name a release after all.
          expect(options.release).to.equal('');
          const warnings = lines.filter((line) => line.includes('no release'));
          expect(warnings, lines.join('\n')).to.have.length(1);
          if (commit) expect(warnings[0]).to.not.include(commit);
        });
      }

      describe('as the real SDK sends it', function () {
        this.timeout(60000);

        const { spawnSync } = require('child_process');
        const fs = require('fs');
        const os = require('os');
        const path = require('path');

        const ELSEWHERE = 'release-from-elsewhere-0001';
        const ELSEWHERE_SHA = 'fedcba9876543210fedcba9876543210fedcba98';

        // Runs the real SDK, as initSentry configures it, in a process of its own (Sentry is
        // initialised once per process, so nothing here reaches the other tests), with a release
        // offered where the SDK looks for one by itself, and returns every envelope it would
        // have sent and the release of the error event among them.
        const sentWith = (oracleCommit) => {
          const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sentry-release-'));
          const output = path.join(dir, 'sent.json');
          const env = { ...process.env, PROBE_OUTPUT: output, SENTRY_RELEASE: ELSEWHERE, GITHUB_SHA: ELSEWHERE_SHA };
          if (oracleCommit === undefined) delete env.ORACLE_COMMIT;
          else env.ORACLE_COMMIT = oracleCommit;
          try {
            const result = spawnSync(process.execPath, [path.resolve(__dirname, 'helpers/sentryReleaseProbe.js')], {
              cwd: path.resolve(__dirname, '..'),
              env,
              encoding: 'utf8',
            });
            expect(result.status, result.stderr).to.equal(0);
            const envelopes = JSON.parse(fs.readFileSync(output, 'utf8'));
            const events = envelopes.flatMap((envelope) =>
              envelope
                .split('\n')
                .filter(Boolean)
                .map((line) => JSON.parse(line))
                .filter((item) => Array.isArray(item?.exception?.values)),
            );
            expect(events, 'the error event').to.have.length(1);
            return { text: envelopes.join('\n'), event: events[0] };
          } finally {
            fs.rmSync(dir, { recursive: true, force: true });
          }
        };

        it('sends no release, and none from elsewhere, when the image carries no commit', () => {
          const { text, event } = sentWith(undefined);

          expect(event).to.not.have.property('release');
          expect(text).to.not.include(ELSEWHERE);
          expect(text).to.not.include(ELSEWHERE_SHA);
        });

        it("sends the image's release, and nothing from elsewhere, when it carries a commit", () => {
          const { text, event } = sentWith(COMMIT);

          expect(event.release).to.equal(`tokenized-ai-agent-oracle@${COMMIT}`);
          expect(text).to.not.include(ELSEWHERE);
          expect(text).to.not.include(ELSEWHERE_SHA);
        });
      });

      it('says nothing about a release when no DSN is set', () => {
        const saved = process.env.SENTRY_DSN;
        delete process.env.SENTRY_DSN;
        const lines = [];
        const stubs = ['log', 'warn'].map((m) =>
          sinon.stub(console, m).callsFake((...args) => lines.push(args.join(' '))),
        );
        try {
          proxyquire('../src/sentryInit', { '@sentry/node': { init: sinon.stub() } }).initSentry();
        } finally {
          stubs.forEach((s) => s.restore());
          if (saved !== undefined) process.env.SENTRY_DSN = saved;
        }

        expect(lines.join('\n')).to.not.include('no release');
      });
    });

    it('scrubs transactions as it scrubs events', () => {
      const options = initWith();

      const scrubbed = options.beforeSendTransaction({
        spans: [{ data: { 'url.full': 'https://rpc.example/v2/not-a-real-key' } }],
      });
      expect(JSON.stringify(scrubbed)).to.not.include('rpc.example');
    });
  });

  describe('fields that hold the path or the query of a request', () => {
    const { refreshRequestSecrets } = require('../src/requestSecrets');
    const KEY = 'aB3dE6gH9jK2mN5pQ8sT';

    afterEach(() => refreshRequestSecrets(process.env));

    it('are redacted by name, since a path has no scheme for the address scrubber to find', () => {
      const result = scrubSensitiveData({
        data: {
          'http.target': `/v2/${KEY}`,
          'http.query': `?dkey=${KEY}`,
          'url.path': `/v2/${KEY}`,
          'url.query': `dkey=${KEY}`,
          query_string: `dkey=${KEY}`,
          'http.method': 'POST',
        },
      });

      expect(JSON.stringify(result)).to.not.include(KEY);
      expect(result.data['http.method']).to.equal('POST');
    });

    it('lose a configured access key wherever else it is written', () => {
      refreshRequestSecrets({ BASE_SEPOLIA_TESTNET_RPC: `https://base.example/v2/${KEY}` });

      const result = scrubSensitiveData({
        transaction: `POST /v2/${KEY}`,
        spans: [{ description: `POST /v2/${KEY}` }],
      });

      expect(result.transaction).to.equal('POST /v2/[REDACTED]');
      expect(JSON.stringify(result)).to.not.include(KEY);
    });
  });

  describe('the oracle\'s own keys', () => {
    const { registerSecretValue, forgetSecretValuesForTest } = require('../src/secretValues');
    const KEY = '59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';

    afterEach(() => forgetSecretValuesForTest());

    it('redacts fields named for the decryption key or key material', () => {
      const result = scrubSensitiveData({ decryptionKey: 'a', key_material: 'b', keyId: 'c' });

      expect(result.decryptionKey).to.equal('[REDACTED]');
      expect(result.key_material).to.equal('[REDACTED]');
      expect(result.keyId).to.equal('c');
    });

    it('removes a registered key from any text, whatever the field is called', () => {
      registerSecretValue(KEY);

      const result = scrubSensitiveData({
        message: `could not use ${KEY}`,
        exception: { values: [{ type: 'Error', value: `bad 0x${KEY.toUpperCase()}` }] },
        breadcrumbs: [{ message: KEY }],
      });

      expect(JSON.stringify(result)).to.not.include(KEY);
      expect(JSON.stringify(result).toLowerCase()).to.not.include(KEY);
      expect(result.message).to.equal('could not use [REDACTED]');
    });

    it('removes a registered key held as bytes', () => {
      registerSecretValue(KEY);
      const bytes = Buffer.from(KEY, 'hex');

      const result = scrubSensitiveData({ extra: { raw: new Uint8Array(bytes), buffer: bytes } });

      expect(result.extra.raw).to.equal('[REDACTED]');
      expect(result.extra.buffer).to.equal('[REDACTED]');
    });

    it('leaves other bytes as they were', () => {
      registerSecretValue(KEY);

      const result = scrubSensitiveData({ extra: { raw: new Uint8Array([1, 2, 3]) } });

      expect(Array.from(Object.values(result.extra.raw))).to.deep.equal([1, 2, 3]);
    });
  });
});
