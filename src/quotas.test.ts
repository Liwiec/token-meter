import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { createEmptySessionState } from './parsers'
import { PRICING_STORAGE_KEY, PricingEngine } from './pricing'
import {
  computeLocalRollingUsage,
  parseOrcaAccountListPayload,
  QuotaEngine,
  QUOTAS_STORAGE_KEY
} from './quotas'
import { TranscriptScanner } from './scanner'
import * as workerModule from './worker'

function sampleAccountListPayload() {
  return {
    ok: true,
    result: {
      antigravity: {
        accounts: [
          {
            id: 'ag-1',
            email: 'victor@example.com',
            authMethod: 'consumer',
            usage: {
              provider: 'antigravity',
              status: 'ok',
              error: null,
              updatedAt: 1794883077445,
              session: {
                usedPercent: 15,
                windowMinutes: 300,
                resetsAt: 1794885620000,
                resetDescription: null
              },
              weekly: {
                usedPercent: 5,
                windowMinutes: 10080,
                resetsAt: 1795472420000,
                resetDescription: null
              },
              buckets: [
                {
                  name: 'Gemini Models · Weekly Limit Remaining',
                  group: 'Gemini Models',
                  windowName: 'Weekly Limit Remaining',
                  usedPercent: 5,
                  windowMinutes: 10080,
                  resetsAt: 1795472420000,
                  resetDescription: null
                },
                {
                  name: 'Gemini Models · Five Hour Limit Remaining',
                  group: 'Gemini Models',
                  windowName: 'Five Hour Limit Remaining',
                  usedPercent: 15,
                  windowMinutes: 300,
                  resetsAt: 1794885620000,
                  resetDescription: null
                },
                {
                  name: 'Claude and GPT models · Weekly Limit Remaining',
                  group: 'Claude and GPT models',
                  windowName: 'Weekly Limit Remaining',
                  usedPercent: 12,
                  windowMinutes: 10080,
                  resetsAt: 1795487876000,
                  resetDescription: null
                },
                {
                  name: 'Claude and GPT models · Five Hour Limit Remaining',
                  group: 'Claude and GPT models',
                  windowName: 'Five Hour Limit Remaining',
                  usedPercent: 30,
                  windowMinutes: 300,
                  resetsAt: 1794901076000,
                  resetDescription: null
                }
              ]
            }
          }
        ],
        activeAccountId: 'ag-1'
      },
      codex: {
        accounts: [],
        activeAccountId: null,
        systemDefault: {
          hasAuth: true,
          authKind: 'oauth',
          email: 'wilson@example.com',
          providerAccountId: 'codex-sys',
          workspaceLabel: null
        }
      },
      claude: {
        accounts: [],
        activeAccountId: null
      },
      rateLimits: {
        claude: {
          provider: 'claude',
          session: null,
          weekly: null,
          updatedAt: 1794883073734,
          error: 'No subscription plan — API key billing',
          status: 'unavailable',
          usageMetadata: {
            credentialSource: 'none',
            authProvenance: 'system',
            failureKind: 'missing-credentials'
          }
        },
        codex: {
          provider: 'codex',
          session: null,
          weekly: {
            usedPercent: 41,
            windowMinutes: 10080,
            resetsAt: 1794988386000,
            resetDescription: 'Wed 3:53 PM'
          },
          rateLimitResetCredits: {
            availableCount: 3,
            totalEarnedCount: 0,
            nextExpiresAt: 1796068433572
          },
          updatedAt: 1794883075178,
          error: null,
          status: 'ok'
        },
        antigravity: {
          provider: 'antigravity',
          session: {
            usedPercent: 15,
            windowMinutes: 300,
            resetsAt: 1794885620000,
            resetDescription: null
          },
          weekly: {
            usedPercent: 5,
            windowMinutes: 10080,
            resetsAt: 1795472420000,
            resetDescription: null
          },
          buckets: [
            {
              name: 'Gemini Models · Weekly Limit Remaining',
              group: 'Gemini Models',
              windowName: 'Weekly Limit Remaining',
              usedPercent: 5,
              windowMinutes: 10080,
              resetsAt: 1795472420000,
              resetDescription: null
            },
            {
              name: 'Gemini Models · Five Hour Limit Remaining',
              group: 'Gemini Models',
              windowName: 'Five Hour Limit Remaining',
              usedPercent: 15,
              windowMinutes: 300,
              resetsAt: 1794885620000,
              resetDescription: null
            },
            {
              name: 'Claude and GPT models · Weekly Limit Remaining',
              group: 'Claude and GPT models',
              windowName: 'Weekly Limit Remaining',
              usedPercent: 12,
              windowMinutes: 10080,
              resetsAt: 1795487876000,
              resetDescription: null
            },
            {
              name: 'Claude and GPT models · Five Hour Limit Remaining',
              group: 'Claude and GPT models',
              windowName: 'Five Hour Limit Remaining',
              usedPercent: 30,
              windowMinutes: 300,
              resetsAt: 1794901076000,
              resetDescription: null
            }
          ],
          updatedAt: 1794883077445,
          error: null,
          status: 'ok',
          usageMetadata: {
            account: {
              id: 'ag-1',
              email: 'victor@example.com'
            }
          }
        },
        antigravityAccounts: [
          {
            accountId: 'ag-1',
            email: 'victor@example.com',
            active: true,
            rateLimits: {
              status: 'ok',
              error: null,
              session: {
                usedPercent: 15,
                windowMinutes: 300,
                resetsAt: 1794885620000,
                resetDescription: null
              },
              weekly: {
                usedPercent: 5,
                windowMinutes: 10080,
                resetsAt: 1795472420000,
                resetDescription: null
              },
              buckets: []
            }
          }
        ],
        inactiveCodexAccounts: [],
        inactiveClaudeAccounts: []
      }
    }
  }
}

describe('Quotas payload parser, local rolling usage, and QuotaEngine', () => {
  test('parses Codex weekly-only plan with reset credits, Antigravity model pools, and unavailable Claude API key billing', () => {
    const providers = parseOrcaAccountListPayload(sampleAccountListPayload())
    assert.equal(providers.length, 3)

    const [codex, antigravity, claude] = providers
    assert.equal(codex.provider, 'codex')
    assert.equal(codex.status, 'ok')
    assert.equal(codex.accountEmail, 'wilson@example.com')
    assert.equal(codex.authKind, 'oauth')
    assert.equal(codex.session, null)
    assert.equal(codex.weekly?.usedPercent, 41)
    assert.equal(codex.weekly?.windowMinutes, 10080)
    assert.equal(codex.weekly?.resetDescription, 'Wed 3:53 PM')
    assert.equal(codex.resetCredits?.availableCount, 3)

    assert.equal(antigravity.provider, 'antigravity')
    assert.equal(antigravity.status, 'ok')
    assert.equal(antigravity.officialQuotaAvailable, true)
    assert.equal(antigravity.accountEmail, 'victor@example.com')
    assert.equal(antigravity.authKind, 'consumer')
    assert.equal(antigravity.pools.length, 2)
    assert.equal(antigravity.pools[0].label, 'Gemini Models')
    assert.equal(antigravity.pools[0].session?.usedPercent, 15)
    assert.equal(antigravity.pools[0].weekly?.usedPercent, 5)
    assert.equal(antigravity.pools[1].label, 'Claude and GPT models')
    assert.equal(antigravity.pools[1].session?.usedPercent, 30)
    assert.equal(antigravity.pools[1].weekly?.usedPercent, 12)
    assert.equal(antigravity.accounts.length, 1)
    assert.equal(antigravity.accounts[0].active, true)

    assert.equal(claude.provider, 'claude')
    assert.equal(claude.status, 'unavailable')
    assert.equal(claude.error, 'No subscription plan — API key billing')
    assert.equal(claude.session, null)
    assert.equal(claude.weekly, null)
  })

  test('marks Orca hosts without Antigravity official quota as local-only while preserving saved accounts', () => {
    const providers = parseOrcaAccountListPayload({
      ok: true,
      result: {
        antigravity: {
          accounts: [
            { id: 'ag-1', email: 'active@example.com', authMethod: 'consumer' },
            { id: 'ag-2', email: 'backup@example.com', authMethod: 'consumer' }
          ],
          activeAccountId: 'ag-1'
        },
        rateLimits: {
          antigravityAccounts: []
        }
      }
    })
    const antigravity = providers.find((provider) => provider.provider === 'antigravity')
    assert.ok(antigravity)
    assert.equal(antigravity.officialQuotaAvailable, false)
    assert.equal(antigravity.status, 'unavailable')
    assert.deepEqual(antigravity.accounts.map((account) => [account.email, account.active]), [
      ['active@example.com', true],
      ['backup@example.com', false]
    ])
  })

  test('backfills top-level Antigravity, Codex, and Claude official quota onto the active account without touching inactive accounts', () => {
    const providers = parseOrcaAccountListPayload({
      ok: true,
      result: {
        antigravity: {
          accounts: [
            { id: 'ag-1', email: 'active@example.com', authMethod: 'consumer' },
            { id: 'ag-2', email: 'backup@example.com', authMethod: 'consumer' }
          ],
          activeAccountId: 'ag-1',
          currentAccount: { email: 'Active@Example.com', authMethod: 'consumer' }
        },
        codex: {
          accounts: [
            { id: 'cx-1', email: 'codex-active@example.com', authKind: 'oauth' },
            { id: 'cx-2', email: 'codex-backup@example.com', authKind: 'oauth' }
          ],
          activeAccountId: 'cx-1'
        },
        claude: {
          accounts: [
            { id: 'cl-1', email: 'claude-active@example.com', authKind: 'oauth' },
            { id: 'cl-2', email: 'claude-backup@example.com', authKind: 'oauth' }
          ],
          activeAccountId: 'cl-1'
        },
        rateLimits: {
          antigravity: {
            provider: 'antigravity',
            status: 'ok',
            error: null,
            updatedAt: 1794883077445,
            session: { usedPercent: 15, windowMinutes: 300, resetsAt: 1794885620000, resetDescription: null },
            weekly: { usedPercent: 5, windowMinutes: 10080, resetsAt: 1795472420000, resetDescription: null },
            buckets: [
              {
                name: 'Gemini Models · Five Hour Limit Remaining',
                group: 'Gemini Models',
                windowName: 'Five Hour Limit Remaining',
                usedPercent: 15,
                windowMinutes: 300,
                resetsAt: 1794885620000,
                resetDescription: null
              },
              {
                name: 'Gemini Models · Weekly Limit Remaining',
                group: 'Gemini Models',
                windowName: 'Weekly Limit Remaining',
                usedPercent: 5,
                windowMinutes: 10080,
                resetsAt: 1795472420000,
                resetDescription: null
              },
              {
                name: 'Claude and GPT models · Five Hour Limit Remaining',
                group: 'Claude and GPT models',
                windowName: 'Five Hour Limit Remaining',
                usedPercent: 30,
                windowMinutes: 300,
                resetsAt: 1794901076000,
                resetDescription: null
              },
              {
                name: 'Claude and GPT models · Weekly Limit Remaining',
                group: 'Claude and GPT models',
                windowName: 'Weekly Limit Remaining',
                usedPercent: 12,
                windowMinutes: 10080,
                resetsAt: 1795487876000,
                resetDescription: null
              }
            ],
            usageMetadata: {
              account: { id: 'ag-1', email: 'ACTIVE@example.com' }
            }
          },
          antigravityAccounts: [],
          codex: {
            provider: 'codex',
            status: 'ok',
            error: null,
            session: null,
            weekly: { usedPercent: 41, windowMinutes: 10080, resetsAt: 1794988386000, resetDescription: 'Wed 3:53 PM' },
            updatedAt: 1794883075178
          },
          inactiveCodexAccounts: [],
          claude: {
            provider: 'claude',
            status: 'unavailable',
            error: 'No subscription plan — API key billing',
            session: null,
            weekly: null,
            updatedAt: 1794883073734
          },
          inactiveClaudeAccounts: []
        }
      }
    })

    const [codex, antigravity, claude] = providers
    assert.equal(antigravity.officialQuotaAvailable, true)
    assert.equal(antigravity.status, 'ok')
    assert.equal(antigravity.pools.length, 2)
    assert.equal(antigravity.accounts.length, 2)
    assert.equal(antigravity.accounts[0].active, true)
    assert.equal(antigravity.accounts[0].status, 'ok')
    assert.equal(antigravity.accounts[0].pools.length, 2)
    assert.equal(antigravity.accounts[0].pools[0].label, 'Gemini Models')
    assert.equal(antigravity.accounts[0].pools[0].session?.usedPercent, 15)
    assert.equal(antigravity.accounts[0].pools[0].weekly?.usedPercent, 5)
    assert.equal(antigravity.accounts[0].pools[1].label, 'Claude and GPT models')
    assert.equal(antigravity.accounts[0].pools[1].session?.usedPercent, 30)
    assert.equal(antigravity.accounts[0].pools[1].weekly?.usedPercent, 12)
    assert.equal(antigravity.accounts[0].session?.usedPercent, 15)
    assert.equal(antigravity.accounts[0].weekly?.usedPercent, 5)
    assert.equal(antigravity.accounts[1].active, false)
    assert.equal(antigravity.accounts[1].status, 'unavailable')
    assert.equal(antigravity.accounts[1].pools.length, 0)
    assert.equal(antigravity.accounts[1].session, null)
    assert.equal(antigravity.accounts[1].weekly, null)
    assert.equal(antigravity.accounts[1].error, null)

    assert.equal(codex.accounts[0].active, true)
    assert.equal(codex.accounts[0].status, 'ok')
    assert.equal(codex.accounts[0].weekly?.usedPercent, 41)
    assert.equal(codex.accounts[1].status, 'unavailable')
    assert.equal(codex.accounts[1].weekly, null)

    assert.equal(claude.accounts[0].active, true)
    assert.equal(claude.accounts[0].error, 'No subscription plan — API key billing')
    assert.equal(claude.accounts[1].error, null)
  })

  test('guards against misattribution when top-level identity hints conflict with the active account and preserves per-account data', () => {
    // 1. currentAccount.email conflict blocks backfill
    const currentEmailMismatch = parseOrcaAccountListPayload({
      ok: true,
      result: {
        antigravity: {
          accounts: [
            { id: 'ag-1', email: 'active@example.com', authMethod: 'consumer' },
            { id: 'ag-2', email: 'other@example.com', authMethod: 'consumer' }
          ],
          activeAccountId: 'ag-1',
          currentAccount: { email: 'other@example.com', authMethod: 'consumer' }
        },
        rateLimits: {
          antigravity: {
            status: 'ok',
            session: { usedPercent: 25, windowMinutes: 300, resetsAt: null, resetDescription: null },
            buckets: [
              {
                name: 'Gemini Models · Five Hour Limit Remaining',
                group: 'Gemini Models',
                windowName: 'Five Hour Limit Remaining',
                usedPercent: 25,
                windowMinutes: 300,
                resetsAt: null,
                resetDescription: null
              }
            ]
          },
          antigravityAccounts: []
        }
      }
    }).find((p) => p.provider === 'antigravity')!
    assert.equal(currentEmailMismatch.accounts[0].pools.length, 0)
    assert.equal(currentEmailMismatch.accounts[0].session, null)
    assert.equal(currentEmailMismatch.accounts[0].status, 'unavailable')

    // 2. usageMetadata.account.id conflict blocks backfill even when email matches or is absent
    const metadataIdMismatch = parseOrcaAccountListPayload({
      ok: true,
      result: {
        antigravity: {
          accounts: [
            { id: 'ag-1', email: 'active@example.com', authMethod: 'consumer' },
            { id: 'ag-2', email: 'backup@example.com', authMethod: 'consumer' }
          ],
          activeAccountId: 'ag-1'
        },
        codex: {
          accounts: [{ id: 'cx-1', email: 'codex-a@example.com', authKind: 'oauth' }],
          activeAccountId: 'cx-1'
        },
        claude: {
          accounts: [{ id: 'cl-1', email: 'claude-a@example.com', authKind: 'oauth' }],
          activeAccountId: 'cl-1'
        },
        rateLimits: {
          antigravity: {
            status: 'ok',
            session: { usedPercent: 40, windowMinutes: 300, resetsAt: null, resetDescription: null },
            usageMetadata: { account: { id: 'ag-2', email: 'backup@example.com' } }
          },
          codex: {
            status: 'ok',
            weekly: { usedPercent: 55, windowMinutes: 10080, resetsAt: null, resetDescription: null },
            usageMetadata: { account: { email: 'codex-other@example.com' } }
          },
          claude: {
            status: 'ok',
            session: { usedPercent: 70, windowMinutes: 300, resetsAt: null, resetDescription: null },
            usageMetadata: { account: { id: 'cl-999' } }
          }
        }
      }
    })
    assert.equal(metadataIdMismatch.find((p) => p.provider === 'antigravity')!.accounts[0].session, null)
    assert.equal(metadataIdMismatch.find((p) => p.provider === 'antigravity')!.accounts[0].status, 'unavailable')
    assert.equal(metadataIdMismatch.find((p) => p.provider === 'codex')!.accounts[0].weekly, null)
    assert.equal(metadataIdMismatch.find((p) => p.provider === 'codex')!.accounts[0].status, 'unavailable')
    assert.equal(metadataIdMismatch.find((p) => p.provider === 'claude')!.accounts[0].session, null)
    assert.equal(metadataIdMismatch.find((p) => p.provider === 'claude')!.accounts[0].status, 'unavailable')

    // 3. Existing per-account quota or error is preserved, not overwritten
    const preserved = parseOrcaAccountListPayload({
      ok: true,
      result: {
        antigravity: {
          accounts: [
            {
              id: 'ag-1',
              email: 'active@example.com',
              authMethod: 'consumer',
              usage: {
                status: 'ok',
                buckets: [
                  {
                    name: 'Gemini Models · Five Hour Limit Remaining',
                    group: 'Gemini Models',
                    windowName: 'Five Hour Limit Remaining',
                    usedPercent: 42,
                    windowMinutes: 300,
                    resetsAt: null,
                    resetDescription: null
                  }
                ]
              }
            }
          ],
          activeAccountId: 'ag-1'
        },
        codex: {
          accounts: [
            {
              id: 'cx-1',
              email: 'codex@example.com',
              authKind: 'oauth',
              status: 'error',
              error: 'Token expired'
            }
          ],
          activeAccountId: 'cx-1'
        },
        rateLimits: {
          antigravity: {
            status: 'ok',
            buckets: [
              {
                name: 'Gemini Models · Five Hour Limit Remaining',
                group: 'Gemini Models',
                windowName: 'Five Hour Limit Remaining',
                usedPercent: 10,
                windowMinutes: 300,
                resetsAt: null,
                resetDescription: null
              },
              {
                name: 'Claude and GPT models · Five Hour Limit Remaining',
                group: 'Claude and GPT models',
                windowName: 'Five Hour Limit Remaining',
                usedPercent: 99,
                windowMinutes: 300,
                resetsAt: null,
                resetDescription: null
              }
            ]
          },
          codex: {
            status: 'ok',
            weekly: { usedPercent: 12, windowMinutes: 10080, resetsAt: null, resetDescription: null }
          }
        }
      }
    })
    const agPreserved = preserved.find((p) => p.provider === 'antigravity')!
    assert.equal(agPreserved.accounts[0].pools.length, 1)
    assert.equal(agPreserved.accounts[0].pools[0].session?.usedPercent, 42)
    const cxPreserved = preserved.find((p) => p.provider === 'codex')!
    assert.equal(cxPreserved.accounts[0].error, 'Token expired')
    assert.equal(cxPreserved.accounts[0].weekly, null)
  })

  test('loadFromCache immediately backfills active account quota on v0.2.8-shaped cache and enforces email misattribution guard', () => {
    const t0 = 1_800_000_000_000
    const pricing = new PricingEngine()
    const engine = new QuotaEngine({
      ttlMs: 5 * 60_000,
      execCli: async () => {
        throw new Error('should not invoke CLI within TTL')
      }
    })

    engine.loadFromCache({
      version: 1,
      syncedAt: t0,
      coveredProviders: ['codex', 'antigravity', 'claude'],
      providers: [
        {
          provider: 'antigravity',
          label: 'Antigravity',
          status: 'ok',
          error: null,
          accountEmail: 'active@example.com',
          authKind: 'consumer',
          session: { usedPercent: 15, windowMinutes: 300, resetsAt: t0 + 3_600_000, resetDescription: null },
          weekly: { usedPercent: 5, windowMinutes: 10080, resetsAt: t0 + 86_400_000, resetDescription: null },
          pools: [
            {
              id: 'gemini-models',
              label: 'Gemini Models',
              session: { usedPercent: 15, windowMinutes: 300, resetsAt: t0 + 3_600_000, resetDescription: null },
              weekly: { usedPercent: 5, windowMinutes: 10080, resetsAt: t0 + 86_400_000, resetDescription: null }
            },
            {
              id: 'claude-and-gpt-models',
              label: 'Claude and GPT models',
              session: { usedPercent: 30, windowMinutes: 300, resetsAt: t0 + 3_600_000, resetDescription: null },
              weekly: { usedPercent: 12, windowMinutes: 10080, resetsAt: t0 + 86_400_000, resetDescription: null }
            }
          ],
          resetCredits: null,
          accounts: [
            {
              id: 'ag-1',
              email: 'ACTIVE@example.com',
              label: null,
              authKind: 'consumer',
              active: true,
              status: 'unavailable',
              session: null,
              weekly: null,
              pools: [],
              error: null
            },
            {
              id: 'ag-2',
              email: 'backup@example.com',
              label: null,
              authKind: 'consumer',
              active: false,
              status: 'unavailable',
              session: null,
              weekly: null,
              pools: [],
              error: null
            }
          ],
          updatedAt: t0,
          officialQuotaAvailable: true
        },
        {
          provider: 'codex',
          label: 'Codex',
          status: 'ok',
          error: null,
          accountEmail: 'different@example.com',
          authKind: 'oauth',
          session: null,
          weekly: { usedPercent: 41, windowMinutes: 10080, resetsAt: t0 + 86_400_000, resetDescription: null },
          pools: [],
          resetCredits: null,
          accounts: [
            {
              id: 'cx-1',
              email: 'active-codex@example.com',
              label: null,
              authKind: 'oauth',
              active: true,
              status: 'unavailable',
              session: null,
              weekly: null,
              pools: [],
              error: null
            }
          ],
          updatedAt: t0
        }
      ]
    })

    assert.equal(engine.needsRefresh(t0 + 60_000), false)
    const snap = engine.getSnapshot([], pricing, t0 + 60_000)
    const ag = snap.providers.find((p) => p.provider === 'antigravity')!
    assert.equal(ag.accounts[0].status, 'ok')
    assert.equal(ag.accounts[0].pools.length, 2)
    assert.equal(ag.accounts[0].pools[0].session?.usedPercent, 15)
    assert.equal(ag.accounts[0].pools[1].weekly?.usedPercent, 12)
    assert.equal(ag.accounts[0].session?.usedPercent, 15)
    assert.equal(ag.accounts[0].weekly?.usedPercent, 5)
    assert.equal(ag.accounts[1].status, 'unavailable')
    assert.equal(ag.accounts[1].pools.length, 0)

    // Mismatched top-level accountEmail in cache must NOT backfill onto active Codex account
    const cx = snap.providers.find((p) => p.provider === 'codex')!
    assert.equal(cx.accounts[0].status, 'unavailable')
    assert.equal(cx.accounts[0].weekly, null)
  })

  test('normalizes 10-digit epoch seconds to ms for resetsAt and nextExpiresAt while preserving ms', () => {
    const payload = sampleAccountListPayload()
    payload.result.rateLimits.codex.weekly.resetsAt = 1794988386
    payload.result.rateLimits.codex.rateLimitResetCredits.nextExpiresAt = 1796068433
    const providers = parseOrcaAccountListPayload(payload)
    assert.equal(providers[0].weekly?.resetsAt, 1794988386000)
    assert.equal(providers[0].resetCredits?.nextExpiresAt, 1796068433000)
    assert.equal(providers[1].session?.resetsAt, 1794885620000)
  })

  test('clamps percentages to [0, 100] and rejects invalid payloads', () => {
    const payload = sampleAccountListPayload()
    payload.result.rateLimits.codex.weekly.usedPercent = 145
    const providers = parseOrcaAccountListPayload(payload)
    assert.equal(providers[0].weekly?.usedPercent, 100)

    let threw = false
    try {
      parseOrcaAccountListPayload({ ok: false, error: 'CLI failure' })
    } catch {
      threw = true
    }
    assert.equal(threw, true)
  })

  test('computes local rolling 5h and 7d tokens, USD cost, turnCount, and sessionCount per provider', () => {
    const now = 1_800_000_000_000
    const pricing = new PricingEngine()

    const sClaude = createEmptySessionState('c1', 'claude', '/tmp/c1.jsonl')
    sClaude.turnsByKey.set('t-old', {
      turnKey: 't-old',
      timestampMs: now - 8 * 86400_000, // outside 7d
      input: 1000,
      output: 500,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 1500,
      durationSec: 1,
      tps: 500,
      model: 'claude-sonnet-4-6',
      explicitCostUsd: 0.5
    })
    sClaude.turnsByKey.set('t-week', {
      turnKey: 't-week',
      timestampMs: now - 2 * 86400_000, // inside 7d, outside 5h
      input: 2000,
      output: 1000,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 3000,
      durationSec: 2,
      tps: 500,
      model: 'claude-sonnet-4-6',
      explicitCostUsd: 1.25
    })
    sClaude.turnsByKey.set('t-5h', {
      turnKey: 't-5h',
      timestampMs: now - 60_000, // inside 5h and 7d
      input: 400,
      output: 600,
      reasoning: 0,
      cacheRead: 100,
      cacheWrite: 0,
      total: 1100,
      durationSec: 1,
      tps: 600,
      model: 'claude-sonnet-4-6',
      explicitCostUsd: 0.25
    })

    const sHelper = createEmptySessionState('c-helper', 'claude', '/tmp/c-helper.jsonl')
    sHelper.isInternalHelper = true
    sHelper.turnsByKey.set('t-help', {
      turnKey: 't-help',
      timestampMs: now - 10_000,
      input: 9999,
      output: 9999,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 19998,
      durationSec: 1,
      tps: 100,
      model: 'claude-sonnet-4-6',
      explicitCostUsd: 10
    })

    const sCodexDupA = createEmptySessionState('x1', 'codex', '/tmp/a/x1.jsonl')
    sCodexDupA.turnsByKey.set('t1', {
      turnKey: 't1',
      timestampMs: now - 30_000,
      input: 100,
      output: 200,
      reasoning: 50,
      cacheRead: 0,
      cacheWrite: 0,
      total: 350,
      durationSec: 1,
      tps: 250,
      model: 'gpt-6.1-sol',
      explicitCostUsd: 0.01
    })
    const sCodexDupB = createEmptySessionState('x1', 'codex', '/tmp/b/x1.jsonl')
    sCodexDupB.turnsByKey.set('t1', {
      turnKey: 't1',
      timestampMs: now - 30_000,
      input: 100,
      output: 200,
      reasoning: 50,
      cacheRead: 0,
      cacheWrite: 0,
      total: 350,
      durationSec: 1,
      tps: 250,
      model: 'gpt-6.1-sol',
      explicitCostUsd: 0.01
    })

    const local = computeLocalRollingUsage([sClaude, sHelper, sCodexDupA, sCodexDupB], pricing, now)
    assert.equal(local.claude.window5h.totalTokens, 1100)
    assert.equal(local.claude.window5h.turnCount, 1)
    assert.equal(local.claude.window5h.sessionCount, 1)
    assert.equal(local.claude.window5h.costUsd, 0.25)
    assert.equal(local.claude.window5h.rateLimitHits, null)

    assert.equal(local.claude.window7d.totalTokens, 4100)
    assert.equal(local.claude.window7d.turnCount, 2)
    assert.equal(local.claude.window7d.sessionCount, 1)
    assert.equal(local.claude.window7d.costUsd, 1.5)

    assert.equal(local.codex.window5h.totalTokens, 350)
    assert.equal(local.codex.window5h.turnCount, 1)
    assert.equal(local.codex.window5h.sessionCount, 1)
  })

  test('computes activity5h (10x30m including now boundary), daily7d (7 local days), modelMix7d (top-3 + other summing to 100%), and cacheHitRate7d', () => {
    // Anchor at 14:15 local time so all 5h buckets stay cleanly on the same local day
    const anchorDate = new Date(2026, 10, 17, 14, 15, 0, 0)
    const now = anchorDate.getTime()
    const pricing = new PricingEngine()

    const sAg = createEmptySessionState('ag-charts', 'antigravity', '/tmp/ag-charts.jsonl')
    // Bucket 0: [now - 5h, now - 4.5h) -> exactly at now - 5h
    sAg.turnsByKey.set('t-b0', {
      turnKey: 't-b0',
      timestampMs: now - 5 * 3600_000,
      input: 1000,
      output: 200,
      reasoning: 0,
      cacheRead: 3000,
      cacheWrite: 0,
      total: 4200,
      durationSec: 2,
      tps: 100,
      model: 'gemini-3.5-pro',
      explicitCostUsd: 0.42
    })
    // Bucket 9: [now - 30m, now] -> exact `now` boundary MUST land in bucket 9 (not dropped!)
    sAg.turnsByKey.set('t-b9-now', {
      turnKey: 't-b9-now',
      timestampMs: now,
      input: 500,
      output: 300,
      reasoning: 0,
      cacheRead: 1500,
      cacheWrite: 0,
      total: 2300,
      durationSec: 1,
      tps: 300,
      model: 'claude-sonnet-4-6',
      explicitCostUsd: 0.23
    })
    // 2 days ago (local calendar day index 4): 3rd model
    const twoDaysAgo = new Date(2026, 10, 15, 10, 0, 0, 0).getTime()
    sAg.turnsByKey.set('t-d2', {
      turnKey: 't-d2',
      timestampMs: twoDaysAgo,
      input: 1000,
      output: 500,
      reasoning: 0,
      cacheRead: 2500,
      cacheWrite: 500,
      total: 4500,
      durationSec: 3,
      tps: 166,
      model: 'gemini-3.5-flash',
      explicitCostUsd: 0.15
    })
    // 6 days ago (oldest local calendar day index 0): 4th and 5th models -> aggregated into "other"
    const sixDaysAgo = new Date(2026, 10, 11, 16, 0, 0, 0).getTime()
    sAg.turnsByKey.set('t-d6-a', {
      turnKey: 't-d6-a',
      timestampMs: sixDaysAgo,
      input: 400,
      output: 200,
      reasoning: 0,
      cacheRead: 400,
      cacheWrite: 0,
      total: 1000,
      durationSec: 1,
      tps: 200,
      model: 'gpt-5.4-mini',
      explicitCostUsd: 0.05
    })
    sAg.turnsByKey.set('t-d6-b', {
      turnKey: 't-d6-b',
      timestampMs: sixDaysAgo + 60_000,
      input: 200,
      output: 100,
      reasoning: 0,
      cacheRead: 200,
      cacheWrite: 0,
      total: 500,
      durationSec: 1,
      tps: 100,
      model: 'gemini-2.5-flash-lite',
      explicitCostUsd: 0.02
    })
    // 8 days ago: outside both daily7d and window7d
    const eightDaysAgo = new Date(2026, 10, 9, 12, 0, 0, 0).getTime()
    sAg.turnsByKey.set('t-old', {
      turnKey: 't-old',
      timestampMs: eightDaysAgo,
      input: 9000,
      output: 1000,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 10000,
      durationSec: 2,
      tps: 500,
      model: 'legacy-model',
      explicitCostUsd: 1.0
    })

    const local = computeLocalRollingUsage([sAg], pricing, now)
    const ag = local.antigravity

    // 1. activity5h: 10 x 30m buckets oldest -> newest
    assert.equal(ag.activity5h.length, 10)
    assert.equal(ag.activity5h[0].startMs, now - 5 * 3600_000)
    assert.equal(ag.activity5h[9].startMs, now - 30 * 60_000)
    assert.equal(ag.activity5h[0].totalTokens, 4200)
    assert.equal(ag.activity5h[0].costUsd, 0.42)
    assert.equal(ag.activity5h[0].turnCount, 1)
    assert.equal(ag.activity5h[9].totalTokens, 2300)
    assert.equal(ag.activity5h[9].costUsd, 0.23)
    assert.equal(ag.activity5h[9].turnCount, 1)
    assert.equal(
      ag.activity5h.reduce((sum, b) => sum + b.totalTokens, 0),
      ag.window5h.totalTokens
    )

    // 2. daily7d: 7 local calendar days oldest -> today
    assert.equal(ag.daily7d.length, 7)
    assert.equal(ag.daily7d[0].dayKey, '2026-11-11')
    assert.equal(ag.daily7d[0].isToday, false)
    assert.equal(ag.daily7d[0].totalTokens, 1500)
    assert.equal(ag.daily7d[0].turnCount, 2)
    assert.equal(ag.daily7d[0].costUsd, 0.07)
    assert.equal(ag.daily7d[4].dayKey, '2026-11-15')
    assert.equal(ag.daily7d[4].totalTokens, 4500)
    assert.equal(ag.daily7d[6].dayKey, '2026-11-17')
    assert.equal(ag.daily7d[6].isToday, true)
    assert.equal(ag.daily7d[6].totalTokens, 6500)
    assert.equal(ag.daily7d[6].turnCount, 2)
    assert.equal(ag.daily7d[6].costUsd, 0.65)

    // 3. modelMix7d: top 3 + aggregated "other" summing cleanly to 100%
    // Totals: gemini-3.5-flash=4500, gemini-3.5-pro=4200, claude-sonnet-4-6=2300, other=1500 (total=12500)
    assert.equal(ag.modelMix7d.length, 4)
    assert.deepEqual(
      ag.modelMix7d.map((m) => [m.model, m.totalTokens, Boolean(m.isOther)]),
      [
        ['gemini-3.5-flash', 4500, false],
        ['gemini-3.5-pro', 4200, false],
        ['claude-sonnet-4-6', 2300, false],
        ['other', 1500, true]
      ]
    )
    assert.equal(
      ag.modelMix7d.reduce((sum, m) => sum + m.pct, 0),
      100
    )
    for (const entry of ag.modelMix7d) {
      assert.ok(Number.isInteger(entry.pct) && entry.pct >= 0)
    }

    // 4. cacheHitRate7d: exact same formula as Stats view (cacheRead / (input + cacheRead + cacheWrite))
    // input=3100, cacheRead=7600, cacheWrite=500 -> denom=11200 -> round(7600/11200*100) = 68
    assert.equal(ag.cacheHitRate7d, 68)
  })

  test('handles zero-token edge cases and exact 3-way tie for modelMix7d and cacheHitRate7d', () => {
    const now = new Date(2026, 10, 17, 12, 0, 0, 0).getTime()
    const pricing = new PricingEngine()

    // Zero-token turn must produce modelMix7d=[] and cacheHitRate7d=null
    const sZero = createEmptySessionState('ag-zero', 'antigravity', '/tmp/ag-zero.jsonl')
    sZero.turnsByKey.set('t0', {
      turnKey: 't0',
      timestampMs: now - 10_000,
      input: 0,
      output: 0,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0,
      durationSec: 1,
      tps: 0,
      model: 'gemini-3.5-pro',
      explicitCostUsd: 0
    })

    // Three equal models + one literally named "other" (when <=3 models, isOther must NOT be set)
    const sTie = createEmptySessionState('codex-tie', 'codex', '/tmp/codex-tie.jsonl')
    for (const model of ['model-a', 'model-b', 'other']) {
      sTie.turnsByKey.set(model, {
        turnKey: model,
        timestampMs: now - 5_000,
        input: 100,
        output: 200,
        reasoning: 0,
        cacheRead: 0,
        cacheWrite: 0,
        total: 300,
        durationSec: 1,
        tps: 200,
        model,
        explicitCostUsd: 0.01
      })
    }

    const local = computeLocalRollingUsage([sZero, sTie], pricing, now)
    assert.equal(local.antigravity.activity5h.length, 10)
    assert.equal(local.antigravity.daily7d.length, 7)
    assert.deepEqual(local.antigravity.modelMix7d, [])
    assert.equal(local.antigravity.cacheHitRate7d, null)

    // Codex has 3 equal models (300 each = 900 total): pct sums to 100 (34+33+33), none marked isOther
    assert.equal(local.codex.modelMix7d.length, 3)
    assert.equal(local.codex.modelMix7d.reduce((s, m) => s + m.pct, 0), 100)
    assert.equal(local.codex.modelMix7d.some((m) => m.isOther === true), false)
    // input=300 < 1000 threshold -> cacheHitRate7d=null
    assert.equal(local.codex.cacheHitRate7d, null)

    // Claude with zero sessions -> empty buckets, empty mix, null cache hit
    assert.equal(local.claude.activity5h.length, 10)
    assert.equal(local.claude.daily7d.length, 7)
    assert.deepEqual(local.claude.modelMix7d, [])
    assert.equal(local.claude.cacheHitRate7d, null)
  })

  test('QuotaEngine deduplicates in-flight refreshes, respects 5m TTL, falls back to cache on error, and aborts cleanly', async () => {
    let calls = 0
    let failNext = false
    let observedAbort = false

    const engine = new QuotaEngine({
      ttlMs: 5 * 60_000,
      execCli: async (signal) => {
        calls++
        signal.addEventListener('abort', () => {
          observedAbort = true
        })
        await new Promise((r) => setTimeout(r, 25))
        if (signal.aborted) throw new Error('Aborted')
        if (failNext) throw new Error('CLI timeout')
        return sampleAccountListPayload()
      }
    })

    const pricing = new PricingEngine()
    const t0 = 1_800_000_000_000

    // Before first fetch -> loading state
    const initial = engine.getSnapshot([], pricing, t0)
    assert.equal(initial.source, 'loading')
    assert.equal(initial.providers.length, 3)
    assert.equal(initial.providers[0].status, 'loading')

    // Concurrent calls deduplicated to 1 CLI execution
    const [r1, r2] = await Promise.all([engine.refresh(false, t0), engine.refresh(false, t0)])
    assert.equal(calls, 1)
    assert.equal(r1.source, 'live')
    assert.equal(r2.source, 'live')
    assert.equal(r1.providers[0].weekly?.usedPercent, 41)

    // Within 5m TTL -> cached without invoking CLI
    assert.equal(engine.needsRefresh(t0 + 60_000), false)
    await engine.refresh(false, t0 + 60_000)
    assert.equal(calls, 1)

    // Force refresh within TTL -> invokes CLI, and on error preserves cached data
    failNext = true
    const afterErr = await engine.refresh(true, t0 + 60_000)
    assert.equal(calls, 2)
    assert.equal(afterErr.source, 'cache')
    assert.equal(afterErr.lastError, 'CLI timeout')
    assert.equal(afterErr.providers[0].weekly?.usedPercent, 41)

    // Abort in-flight call
    failNext = false
    const pSlow = engine.refresh(true, t0 + 400_000)
    engine.abortInFlight()
    await pSlow
    assert.equal(observedAbort, true)

    // TTL expiry after 5 minutes triggers fresh CLI call
    assert.equal(engine.needsRefresh(t0 + 5 * 60_000), true)
    const afterTtl = await engine.refresh(false, t0 + 5 * 60_000)
    assert.equal(calls, 4)
    assert.equal(afterTtl.source, 'live')

    // Storage cache round-trip hydrates another QuotaEngine cleanly
    const cached = engine.toStorableCache()
    assert.ok(cached)
    const restored = new QuotaEngine({
      ttlMs: 5 * 60_000,
      execCli: async () => {
        throw new Error('should not run within TTL')
      }
    })
    restored.loadFromCache(cached)
    assert.equal(restored.needsRefresh(t0 + 5 * 60_000 + 30_000), false)
    const restoredSnap = restored.getSnapshot([], pricing, t0 + 5 * 60_000 + 30_000)
    assert.equal(restoredSnap.source, 'cache')
    assert.equal(restoredSnap.providers[0].weekly?.usedPercent, 41)
    assert.equal(restoredSnap.providers[1].pools.length, 2)

    // Cold-start failure with no cache produces 'error' source
    const coldErrEngine = new QuotaEngine({
      execCli: async () => {
        throw new Error('orca binary missing')
      }
    })
    const errSnap = await coldErrEngine.refresh(true, t0)
    assert.equal(errSnap.source, 'error')
    assert.equal(errSnap.lastError, 'orca binary missing')
    assert.equal(errSnap.providers[0].status, 'error')
  })
})

describe('Worker Quotas RPC & non-blocking integration', () => {
  test('exposes quotas in dashboard.get, accepts quotas tab in view.set, and handles quotas.refresh', async () => {
    const host = mockHost({
      handlers: {
        'workspace.list': () => ({ workspaces: [], truncated: false }),
        'workspace.readContext': () => ({ branch: 'main', displayName: 'main', terminals: [] }),
        'agents.list': () => ({ agents: [] }),
        'statusBar.update': () => ({ ok: true })
      }
    })

    const worker = await mountWorker(workerModule, { host })
    try {
      const snap = await worker.request('dashboard.get', { forceScan: false })
      assert.ok(snap.quotas)
      assert.equal(snap.quotas?.providers.length, 3)

      const view = await worker.request('view.set', { tab: 'quotas' })
      assert.equal(view.tab, 'quotas')

      const refreshed = await worker.request('quotas.refresh', {})
      assert.equal(refreshed.providers.length, 3)
      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
    }
  })
})

describe('Per-agent tracking switches: quota cache, refresh, and historical cache', () => {
  const t0 = 1_800_000_000_000
  const pricing = new PricingEngine()

  test('switching off every cached provider returns to the loading state instead of an empty cache', async () => {
    let failNext = false
    const engine = new QuotaEngine({
      execCli: async () => {
        if (failNext) throw new Error('CLI timeout')
        return sampleAccountListPayload()
      }
    })
    await engine.refresh(true, t0)
    engine.setDisabledProviders(['codex', 'antigravity'])
    assert.deepEqual(engine.toStorableCache()?.providers.map((p) => p.provider), ['claude'])

    engine.setDisabledProviders(['codex', 'claude'])
    assert.equal(engine.toStorableCache(), null)
    assert.equal(engine.needsRefresh(t0 + 1000), true)
    const pending = engine.getSnapshot([], pricing, t0 + 1000)
    assert.equal(pending.source, 'loading')
    assert.equal(pending.syncedAt, null)
    assert.deepEqual(pending.providers.map((p) => [p.provider, p.status]), [['antigravity', 'loading']])

    failNext = true
    const failed = await engine.refresh(false, t0 + 2000)
    assert.equal(failed.source, 'error')
    assert.equal(failed.providers[0].status, 'error')
  })

  test('a provider missing from the cache because it was off is refreshed right away, not after the TTL', async () => {
    let calls = 0
    const writer = new QuotaEngine({ execCli: async () => sampleAccountListPayload() })
    writer.setDisabledProviders(['codex'])
    await writer.refresh(true, t0)
    const cached = writer.toStorableCache()
    assert.deepEqual(cached?.coveredProviders, ['antigravity', 'claude'])

    const reader = new QuotaEngine({
      execCli: async () => {
        calls++
        return sampleAccountListPayload()
      }
    })
    reader.setDisabledProviders([])
    reader.loadFromCache(cached)
    assert.equal(reader.needsRefresh(t0 + 60_000), true)
    const refreshed = await reader.refresh(false, t0 + 60_000)
    assert.equal(calls, 1)
    assert.notEqual(refreshed.providers.find((p) => p.provider === 'codex')?.status, 'unavailable')
    assert.equal(reader.needsRefresh(t0 + 120_000), false)

    const stillOff = new QuotaEngine({ execCli: async () => sampleAccountListPayload() })
    stillOff.setDisabledProviders(['codex'])
    stillOff.loadFromCache(cached)
    assert.equal(stillOff.needsRefresh(t0 + 60_000), false)

    const legacy = new QuotaEngine({ execCli: async () => sampleAccountListPayload() })
    legacy.loadFromCache({ ...reader.toStorableCache(), coveredProviders: undefined })
    assert.equal(legacy.needsRefresh(t0 + 120_000), false)
  })

  test('switching a provider off aborts a running refresh, and the next refresh can start at once', async () => {
    let calls = 0
    let aborted = 0
    const engine = new QuotaEngine({
      execCli: async (signal) => {
        calls++
        signal.addEventListener('abort', () => aborted++)
        await new Promise((r) => setTimeout(r, 25))
        if (signal.aborted) throw new Error('Aborted')
        return sampleAccountListPayload()
      }
    })
    const slow = engine.refresh(true, t0)
    engine.setDisabledProviders(['codex'])
    await slow
    assert.equal(aborted, 1)
    assert.equal(engine.toStorableCache(), null)

    const next = await engine.refresh(false, t0 + 1000)
    assert.equal(calls, 2)
    assert.equal(next.source, 'live')
    assert.deepEqual(engine.toStorableCache()?.providers.map((p) => p.provider), ['antigravity', 'claude'])
  })

  test('sessions of a switched-off agent are dropped from the scanner and from the historical cache', () => {
    const now = Date.now()
    const old = now - 3 * 86_400_000
    const item = (agent: 'claude' | 'codex', sessionId: string) => ({
      sessionId,
      agent,
      filePath: `/nonexistent/${sessionId}.jsonl`,
      sizeBytes: 10,
      mtimeMs: old,
      cwd: null,
      titleHint: null,
      isInternalHelper: false,
      latestModel: null,
      createdAtMs: old,
      updatedAtMs: old,
      turns: [{ k: 't1', ts: old, in: 1, out: 1, rs: 0, cr: 0, cw: 0, tot: 2, dur: null, tps: null, m: null, cost: null }]
    })
    const raw = {
      files: {
        '/nonexistent/c1.jsonl': item('claude', 'c1'),
        '/nonexistent/x1.jsonl': item('codex', 'x1')
      }
    }

    const scanner = new TranscriptScanner({ homeDir: '/nonexistent-home', orcaAppDirs: [] })
    scanner.setDisabledAgents(['codex'])
    scanner.hydrateHistoricalCache(raw)
    assert.equal(scanner.hasDirtyHistoricalCache(), true)
    const first = scanner.consumeHistoricalCacheSnapshot(now)
    assert.deepEqual(Object.values(first?.files ?? {}).map((f) => f.sessionId), ['c1'])

    scanner.setDisabledAgents(['codex', 'claude'])
    assert.equal(scanner.hasDirtyHistoricalCache(), true)
    assert.deepEqual(Object.keys(scanner.consumeHistoricalCacheSnapshot(now)?.files ?? {}), [])
    assert.equal(scanner.getSessions().length, 0)
  })

  test('worker start reads settings before the caches and deletes a quota cache left only with switched-off providers', async () => {
    const writer = new QuotaEngine({ execCli: async () => sampleAccountListPayload() })
    writer.setDisabledProviders(['claude', 'antigravity'])
    await writer.refresh(true, t0)
    const codexOnly = writer.toStorableCache()
    assert.ok(codexOnly)

    const previousBin = process.env.ORCA_BIN
    process.env.ORCA_BIN = '/nonexistent/orca-for-tests'
    const host = mockHost({
      settings: { enableCodex: false },
      storage: {
        [QUOTAS_STORAGE_KEY]: JSON.parse(JSON.stringify({ ...codexOnly, syncedAt: Date.now() }))
      },
      handlers: {
        'workspace.list': () => ({ workspaces: [], truncated: false }),
        'workspace.readContext': () => ({ branch: 'main', displayName: 'main', terminals: [] }),
        'agents.list': () => ({ agents: [] }),
        'statusBar.update': () => ({ ok: true })
      }
    })
    const worker = await mountWorker(workerModule, { host })
    try {
      assert.equal(QUOTAS_STORAGE_KEY in host.data().storage, false)
      const snap = await worker.request('dashboard.get', { forceScan: false })
      assert.deepEqual(snap.quotas?.providers.map((p) => p.provider), ['antigravity', 'claude'])
      assert.equal(snap.quotas?.providers.some((p) => p.status === 'unavailable'), false)
    } finally {
      await worker.deactivate()
      if (previousBin === undefined) delete process.env.ORCA_BIN
      else process.env.ORCA_BIN = previousBin
    }
  })
})

describe('Cold-start quota warm-up resilience & bounded backoff (Antigravity, Codex, Claude)', () => {
  const pricing = new PricingEngine()

  function makeColdStartPayload(overrides?: {
    codexReady?: boolean
    codexStatus?: string
    codexUpdatedAt?: number | null
    codexHasAuth?: boolean
    codexEmail?: string | null
    antigravityReady?: boolean
    antigravityInRateLimits?: boolean
    antigravityRateLimitNull?: boolean
    antigravityStatus?: string
    antigravityUpdatedAt?: number | null
    antigravityError?: string | null
    agyInstalled?: boolean
    chatUsesAgy?: boolean
    chatAgySignedOut?: boolean
    antigravityAccounts?: Array<{ id: string; email: string; authMethod?: string }>
    antigravityActiveId?: string | null
    antigravityCurrentAccount?: { id?: string; email?: string; authMethod?: string } | null
    claudeReady?: boolean
    claudeStatus?: string
    claudeUpdatedAt?: number | null
    claudeError?: string | null
    claudeAccounts?: Array<{ id: string; email: string; authKind?: string }>
    claudeActiveId?: string | null
    baseTimeMs?: number
  }) {
    const base = overrides?.baseTimeMs ?? 1_800_000_000_000
    const codexReady = overrides?.codexReady ?? true
    const antigravityReady = overrides?.antigravityReady ?? false
    const claudeReady = overrides?.claudeReady ?? false
    const antigravityInRateLimits = overrides?.antigravityInRateLimits ?? true

    const agAccounts = overrides?.antigravityAccounts ?? [
      { id: 'ag-1', email: 'victor@example.com', authMethod: 'consumer' }
    ]
    const agActiveId =
      overrides && 'antigravityActiveId' in overrides ? overrides.antigravityActiveId : 'ag-1'

    const rateLimits: Record<string, unknown> = {
      codex: codexReady
        ? {
            provider: 'codex',
            status: 'ok',
            error: null,
            updatedAt: base,
            session: {
              usedPercent: 18,
              windowMinutes: 300,
              resetsAt: base + 3_600_000,
              resetDescription: null
            },
            weekly: {
              usedPercent: 44,
              windowMinutes: 10080,
              resetsAt: base + 5 * 86_400_000,
              resetDescription: 'Wed 3:53 PM'
            }
          }
        : {
            provider: 'codex',
            status: overrides?.codexStatus ?? 'unavailable',
            error: null,
            updatedAt: overrides && 'codexUpdatedAt' in overrides ? overrides.codexUpdatedAt : 0,
            session: null,
            weekly: null
          },
      claude: claudeReady
        ? {
            provider: 'claude',
            status: 'ok',
            error: null,
            updatedAt: base,
            session: {
              usedPercent: 22,
              windowMinutes: 300,
              resetsAt: base + 3_600_000,
              resetDescription: null
            },
            weekly: {
              usedPercent: 9,
              windowMinutes: 10080,
              resetsAt: base + 5 * 86_400_000,
              resetDescription: null
            }
          }
        : {
            provider: 'claude',
            status: overrides?.claudeStatus ?? 'unavailable',
            error:
              overrides && 'claudeError' in overrides
                ? overrides.claudeError
                : 'No subscription plan — API key billing',
            updatedAt:
              overrides && 'claudeUpdatedAt' in overrides ? overrides.claudeUpdatedAt : base,
            session: null,
            weekly: null
          },
      antigravityAccounts: [],
      inactiveCodexAccounts: [],
      inactiveClaudeAccounts: []
    }

    if (antigravityInRateLimits) {
      if (overrides?.antigravityRateLimitNull) {
        rateLimits.antigravity = null
      } else if (antigravityReady) {
        rateLimits.antigravity = {
          provider: 'antigravity',
          status: 'ok',
          error: null,
          updatedAt: base + 26_000,
          session: {
            usedPercent: 20,
            windowMinutes: 300,
            resetsAt: base + 3_600_000,
            resetDescription: null
          },
          weekly: {
            usedPercent: 8,
            windowMinutes: 10080,
            resetsAt: base + 6 * 86_400_000,
            resetDescription: null
          },
          buckets: [
            {
              name: 'Gemini Models · Five Hour Limit Remaining',
              group: 'Gemini Models',
              windowName: 'Five Hour Limit Remaining',
              usedPercent: 20,
              windowMinutes: 300,
              resetsAt: base + 3_600_000,
              resetDescription: null
            },
            {
              name: 'Gemini Models · Weekly Limit Remaining',
              group: 'Gemini Models',
              windowName: 'Weekly Limit Remaining',
              usedPercent: 8,
              windowMinutes: 10080,
              resetsAt: base + 6 * 86_400_000,
              resetDescription: null
            },
            {
              name: 'Claude and GPT models · Five Hour Limit Remaining',
              group: 'Claude and GPT models',
              windowName: 'Five Hour Limit Remaining',
              usedPercent: 35,
              windowMinutes: 300,
              resetsAt: base + 3_600_000,
              resetDescription: null
            },
            {
              name: 'Claude and GPT models · Weekly Limit Remaining',
              group: 'Claude and GPT models',
              windowName: 'Weekly Limit Remaining',
              usedPercent: 14,
              windowMinutes: 10080,
              resetsAt: base + 6 * 86_400_000,
              resetDescription: null
            }
          ],
          usageMetadata:
            agActiveId !== null
              ? { account: { id: agActiveId, email: agAccounts.find((a) => a.id === agActiveId)?.email ?? null } }
              : undefined
        }
      } else {
        rateLimits.antigravity = {
          provider: 'antigravity',
          status: overrides?.antigravityStatus ?? 'unavailable',
          error: overrides?.antigravityError ?? null,
          updatedAt:
            overrides && 'antigravityUpdatedAt' in overrides ? overrides.antigravityUpdatedAt : 0,
          session: null,
          weekly: null,
          buckets: []
        }
      }
    }

    const antigravitySection: Record<string, unknown> = {
      accounts: agAccounts,
      activeAccountId: agActiveId,
      agyInstalled: overrides?.agyInstalled ?? true,
      chatAgySignedOut: overrides?.chatAgySignedOut ?? false
    }
    if (overrides && 'chatUsesAgy' in overrides) {
      antigravitySection.chatUsesAgy = overrides.chatUsesAgy
    }
    if (overrides?.antigravityCurrentAccount) {
      antigravitySection.currentAccount = overrides.antigravityCurrentAccount
    }

    return {
      ok: true,
      result: {
        antigravity: antigravitySection,
        codex: {
          accounts: [],
          activeAccountId: null,
          systemDefault: {
            hasAuth: overrides?.codexHasAuth ?? true,
            authKind: 'oauth',
            email: overrides && 'codexEmail' in overrides ? overrides.codexEmail : 'wilson@example.com'
          }
        },
        claude: {
          accounts: overrides?.claudeAccounts ?? [],
          activeAccountId: overrides?.claudeActiveId ?? null
        },
        rateLimits
      }
    }
  }

  test('1. Real cold-start sequence preserves cached Antigravity official pools while updating Codex immediately, then recovers and restores 5m TTL', async () => {
    const t0 = 1_794_883_200_000 // 09:15:12 baseline
    // Build a valid prior cache with Antigravity official pools (unexpired resetsAt)
    const seedPayload = sampleAccountListPayload()
    const seedEngine = new QuotaEngine({ execCli: async () => seedPayload })
    await seedEngine.refresh(true, t0 - 10 * 60_000)
    const priorCache = seedEngine.toStorableCache()
    assert.ok(priorCache)

    let phase = 0
    const engine = new QuotaEngine({
      ttlMs: 5 * 60_000,
      execCli: async () => {
        phase++
        if (phase === 1) {
          // 09:15:12: Codex is fresh & ok (44%), Antigravity is still warming up (updatedAt: 0, no chatUsesAgy)
          return makeColdStartPayload({
            baseTimeMs: t0,
            codexReady: true,
            antigravityReady: false,
            antigravityUpdatedAt: 0,
            agyInstalled: true
          })
        }
        // 09:15:38: Antigravity finishes fetching real official pools (20% / 8% / 35% / 14%)
        return makeColdStartPayload({
          baseTimeMs: t0,
          codexReady: true,
          antigravityReady: true,
          agyInstalled: true
        })
      }
    })
    engine.loadFromCache(priorCache)

    // Cold-start refresh at t0 (prior cache is >5m old so needsRefresh is true)
    assert.equal(engine.needsRefresh(t0), true)
    const coldSnap = await engine.refresh(false, t0)
    assert.equal(coldSnap.source, 'live')

    // Codex updated immediately to fresh live 44%
    const codex1 = coldSnap.providers.find((p) => p.provider === 'codex')!
    assert.equal(codex1.status, 'ok')
    assert.equal(codex1.weekly?.usedPercent, 44)

    // Antigravity reused cached official pools without flashing Local only!
    const ag1 = coldSnap.providers.find((p) => p.provider === 'antigravity')!
    assert.equal(ag1.status, 'ok')
    assert.equal(ag1.officialQuotaAvailable, true)
    assert.equal(ag1.pools.length, 2)
    assert.equal(ag1.pools[0].session?.usedPercent, 15)
    assert.equal(ag1.accounts[0].status, 'ok')
    assert.equal(ag1.accounts[0].pools.length, 2)

    // Disk cache preserves valid official pools AND excludes 'antigravity' from coveredProviders
    const midCache = engine.toStorableCache()
    assert.ok(midCache)
    assert.equal(midCache.coveredProviders?.includes('antigravity'), false)
    assert.equal(midCache.coveredProviders?.includes('codex'), true)
    assert.equal(midCache.coveredProviders?.includes('claude'), true)
    const cachedAg = midCache.providers.find((p) => p.provider === 'antigravity')!
    assert.equal(cachedAg.status, 'ok')
    assert.equal(cachedAg.officialQuotaAvailable, true)
    assert.equal(cachedAg.pools.length, 2)

    // Short warmup backoff scheduled at +12s: not due at +5s, due at +12s
    assert.equal(engine.getNextWarmupDelayMs(t0), 12_000)
    assert.equal(engine.needsRefresh(t0 + 5_000), false)
    assert.equal(engine.needsRefresh(t0 + 12_000), true)

    // Recovery fetch at +26s (e.g. 09:15:38) updates live pools, clears warmup state, restores 5m TTL
    const recoveredSnap = await engine.refresh(false, t0 + 26_000)
    const ag2 = recoveredSnap.providers.find((p) => p.provider === 'antigravity')!
    assert.equal(ag2.status, 'ok')
    assert.equal(ag2.officialQuotaAvailable, true)
    assert.equal(ag2.pools[0].session?.usedPercent, 20)
    assert.equal(ag2.pools[1].session?.usedPercent, 35)
    assert.equal(engine.getNextWarmupDelayMs(t0 + 26_000), null)
    assert.equal(engine.needsRefresh(t0 + 26_000 + 60_000), false)
    assert.equal(engine.needsRefresh(t0 + 26_000 + 5 * 60_000), true)

    const finalCache = engine.toStorableCache()
    assert.ok(finalCache?.coveredProviders?.includes('antigravity'))
  })

  test('2. First boot with no disk cache and fetching/idle statuses across Antigravity, Codex, and Claude enters loading then transitions to ok', async () => {
    const t0 = 1_800_000_000_000

    // Direct parser verification for fetching/idle normalization (pure & backward-compatible)
    const parsedFetching = parseOrcaAccountListPayload(
      makeColdStartPayload({
        baseTimeMs: t0,
        codexReady: false,
        codexStatus: 'fetching',
        codexUpdatedAt: 0,
        antigravityReady: false,
        antigravityStatus: 'fetching',
        antigravityUpdatedAt: 0,
        claudeReady: false,
        claudeStatus: 'idle',
        claudeUpdatedAt: 0,
        claudeError: null
      })
    )
    assert.equal(parsedFetching.find((p) => p.provider === 'codex')?.status, 'loading')
    assert.equal(parsedFetching.find((p) => p.provider === 'antigravity')?.status, 'loading')
    assert.equal(parsedFetching.find((p) => p.provider === 'claude')?.status, 'loading')

    // fetching/idle with an error -> 'error'; with a window -> 'ok'
    const parsedFetchingWithErr = parseOrcaAccountListPayload(
      makeColdStartPayload({
        baseTimeMs: t0,
        codexReady: false,
        codexStatus: 'fetching',
        claudeReady: false,
        claudeStatus: 'idle',
        claudeError: 'Auth error'
      })
    )
    assert.equal(parsedFetchingWithErr.find((p) => p.provider === 'claude')?.status, 'error')

    let call = 0
    const engine = new QuotaEngine({
      ttlMs: 5 * 60_000,
      execCli: async () => {
        call++
        if (call === 1) {
          return makeColdStartPayload({
            baseTimeMs: t0,
            codexReady: false,
            codexStatus: 'fetching',
            codexUpdatedAt: 0,
            antigravityReady: false,
            antigravityStatus: 'idle',
            antigravityUpdatedAt: 0,
            claudeReady: false,
            claudeStatus: 'fetching',
            claudeUpdatedAt: 0,
            claudeError: null,
            claudeAccounts: [{ id: 'cl-1', email: 'claude@example.com', authKind: 'oauth' }],
            claudeActiveId: 'cl-1'
          })
        }
        return makeColdStartPayload({
          baseTimeMs: t0,
          codexReady: true,
          antigravityReady: true,
          claudeReady: true,
          claudeAccounts: [{ id: 'cl-1', email: 'claude@example.com', authKind: 'oauth' }],
          claudeActiveId: 'cl-1'
        })
      }
    })

    const first = await engine.refresh(false, t0)
    assert.deepEqual(
      first.providers.map((p) => [p.provider, p.status]),
      [
        ['codex', 'loading'],
        ['antigravity', 'loading'],
        ['claude', 'loading']
      ]
    )
    assert.equal(engine.getNextWarmupDelayMs(t0), 12_000)

    const second = await engine.refresh(false, t0 + 12_000)
    assert.deepEqual(
      second.providers.map((p) => [p.provider, p.status]),
      [
        ['codex', 'ok'],
        ['antigravity', 'ok'],
        ['claude', 'ok']
      ]
    )
    assert.equal(engine.getNextWarmupDelayMs(t0 + 12_000), null)
  })

  test('3. Mid-warmup Orca restart never restores a stuck loading state and immediately requires refresh', async () => {
    const t0 = 1_800_000_000_000
    const engine1 = new QuotaEngine({
      ttlMs: 5 * 60_000,
      execCli: async () =>
        makeColdStartPayload({
          baseTimeMs: t0,
          codexReady: true,
          antigravityReady: false,
          antigravityStatus: 'fetching',
          antigravityUpdatedAt: 0
        })
    })
    const midSnap = await engine1.refresh(false, t0)
    assert.equal(midSnap.providers.find((p) => p.provider === 'antigravity')?.status, 'loading')

    const stored = engine1.toStorableCache()
    assert.ok(stored)
    // Persisted cache coerces transient loading -> unavailable and excludes antigravity from coveredProviders
    assert.equal(stored.providers.find((p) => p.provider === 'antigravity')?.status, 'unavailable')
    assert.equal(stored.coveredProviders?.includes('antigravity'), false)

    const engine2 = new QuotaEngine({
      ttlMs: 5 * 60_000,
      execCli: async () => sampleAccountListPayload()
    })
    engine2.loadFromCache(stored)
    assert.equal(engine2.needsRefresh(t0 + 1_000), true)
    const restoredSnap = engine2.getSnapshot([], pricing, t0 + 1_000)
    assert.equal(restoredSnap.providers.find((p) => p.provider === 'antigravity')?.status, 'unavailable')

    // Even if an older/hand-crafted cache on disk contains status: 'loading', loadFromCache normalizes it
    const engine3 = new QuotaEngine({ execCli: async () => sampleAccountListPayload() })
    engine3.loadFromCache({
      ...stored,
      providers: stored.providers.map((p) =>
        p.provider === 'antigravity' ? { ...p, status: 'loading' } : p
      )
    })
    assert.equal(
      engine3.getSnapshot([], pricing, t0 + 1_000).providers.find((p) => p.provider === 'antigravity')?.status,
      'unavailable'
    )
  })

  test('4. Cross-account switch guard blocks cached reuse while single-account system login safely reuses cache', async () => {
    const t0 = 1_794_883_200_000

    // Seed cache with active account ag-1 (victor@example.com)
    const seed = new QuotaEngine({ execCli: async () => sampleAccountListPayload() })
    await seed.refresh(true, t0 - 10 * 60_000)
    const ag1Cache = seed.toStorableCache()!

    // Case A: Cold-start payload switched to ag-2 (other@example.com) -> MUST NOT reuse ag-1 pools
    const switchedEngine = new QuotaEngine({
      execCli: async () =>
        makeColdStartPayload({
          baseTimeMs: t0,
          codexReady: true,
          antigravityReady: false,
          antigravityUpdatedAt: 0,
          antigravityAccounts: [
            { id: 'ag-1', email: 'victor@example.com', authMethod: 'consumer' },
            { id: 'ag-2', email: 'other@example.com', authMethod: 'consumer' }
          ],
          antigravityActiveId: 'ag-2',
          antigravityCurrentAccount: { id: 'ag-2', email: 'other@example.com', authMethod: 'consumer' }
        })
    })
    switchedEngine.loadFromCache(ag1Cache)
    const switchedSnap = await switchedEngine.refresh(false, t0)
    const agSwitched = switchedSnap.providers.find((p) => p.provider === 'antigravity')!
    assert.equal(agSwitched.status, 'loading')
    assert.equal(agSwitched.pools.length, 0)
    assert.equal(agSwitched.accountEmail, 'other@example.com')
    assert.equal(agSwitched.officialQuotaAvailable, false)

    // Case B: Vault mode switch (ag-1 active -> system login with accounts: []) -> MUST NOT reuse
    const modeSwitched = new QuotaEngine({
      execCli: async () =>
        makeColdStartPayload({
          baseTimeMs: t0,
          codexReady: true,
          antigravityReady: false,
          antigravityUpdatedAt: 0,
          antigravityAccounts: [],
          antigravityActiveId: null
        })
    })
    modeSwitched.loadFromCache(ag1Cache)
    const modeSnap = await modeSwitched.refresh(false, t0)
    const agMode = modeSnap.providers.find((p) => p.provider === 'antigravity')!
    assert.equal(agMode.status, 'loading')
    assert.equal(agMode.pools.length, 0)

    // Case C: Single-account system login (prev accounts=[], prevEmail='victor@example.com', cold-start accounts=[], nextEmail=null) -> MUST reuse!
    const sysSeed = new QuotaEngine({
      execCli: async () =>
        makeColdStartPayload({
          baseTimeMs: t0,
          codexReady: true,
          antigravityReady: true,
          antigravityAccounts: [],
          antigravityActiveId: null,
          antigravityCurrentAccount: { email: 'victor@example.com', authMethod: 'consumer' }
        })
    })
    await sysSeed.refresh(true, t0 - 10 * 60_000)
    const sysCache = sysSeed.toStorableCache()!

    const sysCold = new QuotaEngine({
      execCli: async () =>
        makeColdStartPayload({
          baseTimeMs: t0,
          codexReady: true,
          antigravityReady: false,
          antigravityRateLimitNull: true,
          antigravityAccounts: [],
          antigravityActiveId: null
        })
    })
    sysCold.loadFromCache(sysCache)
    const sysSnap = await sysCold.refresh(false, t0)
    const agSys = sysSnap.providers.find((p) => p.provider === 'antigravity')!
    assert.equal(agSys.status, 'ok')
    assert.equal(agSys.officialQuotaAvailable, true)
    assert.equal(agSys.pools.length, 2)
    assert.equal(agSys.accountEmail, 'victor@example.com')

    // Case D: Inactive-account identity conflict (nextActive has no id/email, but prevEmail belongs to an inactive account) -> MUST NOT reuse
    const inactiveConflict = new QuotaEngine({
      execCli: async () => ({
        ok: true,
        result: {
          antigravity: {
            accounts: [
              { id: null, email: null, active: true, authMethod: 'consumer' },
              { id: 'ag-1', email: 'victor@example.com', active: false, authMethod: 'consumer' }
            ],
            activeAccountId: null,
            agyInstalled: true,
            chatAgySignedOut: false
          },
          codex: { accounts: [], activeAccountId: null, systemDefault: { hasAuth: false } },
          claude: { accounts: [], activeAccountId: null },
          rateLimits: {
            antigravity: {
              provider: 'antigravity',
              status: 'unavailable',
              error: null,
              updatedAt: 0,
              session: null,
              weekly: null,
              buckets: []
            },
            codex: { provider: 'codex', status: 'unavailable', error: null, updatedAt: t0, session: null, weekly: null },
            claude: { provider: 'claude', status: 'unavailable', error: null, updatedAt: t0, session: null, weekly: null }
          }
        }
      })
    })
    inactiveConflict.loadFromCache(ag1Cache)
    const inactiveSnap = await inactiveConflict.refresh(false, t0)
    const agInactive = inactiveSnap.providers.find((p) => p.provider === 'antigravity')!
    assert.equal(agInactive.status, 'loading')
    assert.equal(agInactive.pools.length, 0)
  })

  test('5. Expired cached window guard rejects reuse when all resetsAt are <= now', async () => {
    const t0 = 1_800_000_000_000
    // sampleAccountListPayload has max resetsAt = 1795487876000 (< t0 = 1800000000000)
    const seed = new QuotaEngine({ execCli: async () => sampleAccountListPayload() })
    await seed.refresh(true, t0 - 10 * 60_000)
    const expiredCache = seed.toStorableCache()!

    const engine = new QuotaEngine({
      execCli: async () =>
        makeColdStartPayload({
          baseTimeMs: t0,
          codexReady: true,
          antigravityReady: false,
          antigravityUpdatedAt: 0
        })
    })
    engine.loadFromCache(expiredCache)

    const snap = await engine.refresh(false, t0)
    const ag = snap.providers.find((p) => p.provider === 'antigravity')!
    assert.equal(ag.status, 'loading')
    assert.equal(ag.pools.length, 0)
    assert.equal(ag.officialQuotaAvailable, false)
    assert.equal(engine.getNextWarmupDelayMs(t0), 12_000)
  })

  test('6. Bounded retry convergence & anti-flicker lock: old Orca (<1.4.287) gets 0 retries; continuous updatedAt=0 converges after 3 retries and stays settled until manual refresh or account switch', async () => {
    const t0 = 1_800_000_000_000

    // Part A: Old Orca (< 1.4.287, no 'antigravity' key in rateLimits) -> 0 retries, immediate Local only
    const oldOrcaEngine = new QuotaEngine({
      execCli: async () =>
        makeColdStartPayload({
          baseTimeMs: t0,
          codexReady: true,
          antigravityInRateLimits: false,
          agyInstalled: true
        })
    })
    const oldSnap = await oldOrcaEngine.refresh(false, t0)
    const oldAg = oldSnap.providers.find((p) => p.provider === 'antigravity')!
    assert.equal(oldAg.status, 'unavailable')
    assert.equal(oldAg.officialQuotaAvailable, false)
    assert.equal(oldOrcaEngine.getNextWarmupDelayMs(t0), null)

    // Part B: Orca >= 1.4.287 with continuous updatedAt: 0 (status-bar usage disabled)
    let calls = 0
    let activeId = 'ag-1'
    let activeEmail = 'victor@example.com'
    const engine = new QuotaEngine({
      ttlMs: 5 * 60_000,
      warmupRetryDelaysMs: [12_000, 18_000, 25_000],
      execCli: async () => {
        calls++
        return makeColdStartPayload({
          baseTimeMs: t0,
          codexReady: true,
          antigravityReady: false,
          antigravityUpdatedAt: 0,
          agyInstalled: true,
          antigravityAccounts: [{ id: activeId, email: activeEmail, authMethod: 'consumer' }],
          antigravityActiveId: activeId
        })
      }
    })

    // Initial fetch -> retry #1 at +12s
    const r0 = await engine.refresh(false, t0)
    assert.equal(calls, 1)
    assert.equal(r0.providers.find((p) => p.provider === 'antigravity')?.status, 'loading')
    assert.equal(engine.getNextWarmupDelayMs(t0), 12_000)

    // Retry #1 at +12s -> retry #2 at +18s
    const t1 = t0 + 12_000
    const r1 = await engine.refresh(false, t1)
    assert.equal(calls, 2)
    assert.equal(r1.providers.find((p) => p.provider === 'antigravity')?.status, 'loading')
    assert.equal(engine.getNextWarmupDelayMs(t1), 18_000)

    // Retry #2 at +30s -> retry #3 at +25s
    const t2 = t1 + 18_000
    const r2 = await engine.refresh(false, t2)
    assert.equal(calls, 3)
    assert.equal(r2.providers.find((p) => p.provider === 'antigravity')?.status, 'loading')
    assert.equal(engine.getNextWarmupDelayMs(t2), 25_000)

    // Retry #3 at +55s -> exhausted! Settles cleanly to Local only, included in coveredProviders, no more retries
    const t3 = t2 + 25_000
    const r3 = await engine.refresh(false, t3)
    assert.equal(calls, 4)
    const settledAg = r3.providers.find((p) => p.provider === 'antigravity')!
    assert.equal(settledAg.status, 'unavailable')
    assert.equal(settledAg.officialQuotaAvailable, false)
    assert.equal(engine.getNextWarmupDelayMs(t3), null)
    assert.equal(engine.toStorableCache()?.coveredProviders?.includes('antigravity'), true)

    // Subsequent +5m TTL background refresh stays Local only with zero loading flicker and zero extra retries
    const t4 = t3 + 5 * 60_000
    assert.equal(engine.needsRefresh(t4), true)
    const r4 = await engine.refresh(false, t4)
    assert.equal(calls, 5)
    const ttlAg = r4.providers.find((p) => p.provider === 'antigravity')!
    assert.equal(ttlAg.status, 'unavailable')
    assert.equal(ttlAg.officialQuotaAvailable, false)
    assert.equal(engine.getNextWarmupDelayMs(t4), null)

    // Manual refresh(true) re-enables one warm-up cycle
    const t5 = t4 + 10_000
    const r5 = await engine.refresh(true, t5)
    assert.equal(calls, 6)
    assert.equal(r5.providers.find((p) => p.provider === 'antigravity')?.status, 'loading')
    assert.equal(engine.getNextWarmupDelayMs(t5), 12_000)

    // Exhaust manual cycle, then switch active account -> re-enables warm-up cycle automatically
    await engine.refresh(false, t5 + 12_000)
    await engine.refresh(false, t5 + 30_000)
    const rExhaust2 = await engine.refresh(false, t5 + 55_000)
    assert.equal(rExhaust2.providers.find((p) => p.provider === 'antigravity')?.status, 'unavailable')
    assert.equal(engine.getNextWarmupDelayMs(t5 + 55_000), null)

    activeId = 'ag-2'
    activeEmail = 'new@example.com'
    const t6 = t5 + 55_000 + 5 * 60_000
    const rSwitched = await engine.refresh(false, t6)
    assert.equal(rSwitched.providers.find((p) => p.provider === 'antigravity')?.status, 'loading')
    assert.equal(engine.getNextWarmupDelayMs(t6), 12_000)

    // Part C: CLI error during warmup retries advances backoff (no 0ms tight loop) and clears stuck loading on exhaustion
    let errCalls = 0
    const errEngine = new QuotaEngine({
      warmupRetryDelaysMs: [10_000, 20_000],
      execCli: async () => {
        errCalls++
        if (errCalls === 1) {
          return makeColdStartPayload({
            baseTimeMs: t0,
            codexReady: true,
            antigravityReady: false,
            antigravityUpdatedAt: 0
          })
        }
        throw new Error('CLI transient failure')
      }
    })
    const e0 = await errEngine.refresh(false, t0)
    assert.equal(e0.providers.find((p) => p.provider === 'antigravity')?.status, 'loading')
    assert.equal(errEngine.getNextWarmupDelayMs(t0), 10_000)

    // Retry #1 throws -> advances to 20s slot instead of 0ms loop
    await errEngine.refresh(false, t0 + 10_000)
    assert.equal(errEngine.getNextWarmupDelayMs(t0 + 10_000), 20_000)

    // Retry #2 throws -> exhausts warmup, clears timer, coerces stuck loading -> unavailable
    const e2 = await errEngine.refresh(false, t0 + 30_000)
    assert.equal(errEngine.getNextWarmupDelayMs(t0 + 30_000), null)
    assert.equal(e2.providers.find((p) => p.provider === 'antigravity')?.status, 'unavailable')

    // Part D: Codex and Claude also reuse cached official windows on cold-start updatedAt: 0
    const ccSeed = new QuotaEngine({
      execCli: async () =>
        makeColdStartPayload({
          baseTimeMs: t0,
          codexReady: true,
          antigravityReady: true,
          claudeReady: true,
          claudeAccounts: [{ id: 'cl-1', email: 'claude@example.com', authKind: 'oauth' }],
          claudeActiveId: 'cl-1'
        })
    })
    await ccSeed.refresh(true, t0 - 10 * 60_000)
    const ccCache = ccSeed.toStorableCache()!

    const ccCold = new QuotaEngine({
      execCli: async () =>
        makeColdStartPayload({
          baseTimeMs: t0,
          codexReady: false,
          codexHasAuth: true,
          codexUpdatedAt: 0,
          antigravityReady: true,
          claudeReady: false,
          claudeError: null,
          claudeUpdatedAt: 0,
          claudeAccounts: [{ id: 'cl-1', email: 'claude@example.com', authKind: 'oauth' }],
          claudeActiveId: 'cl-1'
        })
    })
    ccCold.loadFromCache(ccCache)
    const ccSnap = await ccCold.refresh(false, t0)
    assert.equal(ccSnap.providers.find((p) => p.provider === 'codex')?.status, 'ok')
    assert.equal(ccSnap.providers.find((p) => p.provider === 'codex')?.weekly?.usedPercent, 44)
    assert.equal(ccSnap.providers.find((p) => p.provider === 'claude')?.status, 'ok')
    assert.equal(ccSnap.providers.find((p) => p.provider === 'claude')?.session?.usedPercent, 22)
    assert.equal(ccCold.getNextWarmupDelayMs(t0), 12_000)
    const ccMid = ccCold.toStorableCache()!
    assert.equal(ccMid.coveredProviders?.includes('codex'), false)
    assert.equal(ccMid.coveredProviders?.includes('claude'), false)
    assert.equal(ccMid.coveredProviders?.includes('antigravity'), true)
  })

  test('7. Explicit errors, completed fetches (updatedAt > 0), signed-out, and uninstalled trigger 0 warm-up retries', async () => {
    const t0 = 1_800_000_000_000

    const cases = [
      {
        name: 'explicit error on antigravity',
        payload: makeColdStartPayload({
          baseTimeMs: t0,
          antigravityError: 'No subscription plan — API key billing',
          antigravityUpdatedAt: 0
        })
      },
      {
        name: 'completed fetch with updatedAt > 0',
        payload: makeColdStartPayload({
          baseTimeMs: t0,
          antigravityUpdatedAt: t0 - 1_000
        })
      },
      {
        name: 'chatAgySignedOut === true',
        payload: makeColdStartPayload({
          baseTimeMs: t0,
          agyInstalled: true,
          chatAgySignedOut: true,
          antigravityUpdatedAt: 0
        })
      },
      {
        name: 'agyInstalled === false',
        payload: makeColdStartPayload({
          baseTimeMs: t0,
          agyInstalled: false,
          antigravityUpdatedAt: 0
        })
      },
      {
        name: 'unconfigured codex/claude with no auth and no accounts',
        payload: makeColdStartPayload({
          baseTimeMs: t0,
          codexReady: false,
          codexHasAuth: false,
          codexEmail: null,
          codexUpdatedAt: 0,
          antigravityReady: true,
          claudeReady: false,
          claudeError: null,
          claudeUpdatedAt: 0,
          claudeAccounts: []
        })
      }
    ]

    for (const c of cases) {
      const engine = new QuotaEngine({ execCli: async () => c.payload })
      const snap = await engine.refresh(false, t0)
      assert.equal(engine.getNextWarmupDelayMs(t0), null, `Expected 0 warmup retries for: ${c.name}`)
      assert.equal(
        snap.providers.some((p) => p.status === 'loading'),
        false,
        `Expected no loading status for: ${c.name}`
      )
    }
  })

  test('8. Worker quotaWarmupTimer retries to recovery and cancels cleanly on disabling Antigravity or deactivate()', async () => {
    const t0 = Date.now()
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-quota-warmup-worker-'))
    const prevHome = process.env.TOKEN_PULSE_HOME_DIR
    const prevOrca = process.env.TOKEN_PULSE_ORCA_DATA_DIR
    const prevFetch = globalThis.fetch
    process.env.TOKEN_PULSE_HOME_DIR = tmpHome
    process.env.TOKEN_PULSE_ORCA_DATA_DIR = path.join(tmpHome, '.orca')
    globalThis.fetch = (async () => {
      throw new Error('offline in test')
    }) as typeof fetch
    workerModule.setWorktreePsRunnerForTests(async () => ({ ok: true, result: { worktrees: [] } }))
    const freshPricingCache = {
      version: 1,
      syncedAt: t0,
      rates: { 'gpt-5': { input: 1.25, output: 10, cacheRead: 0.125 } }
    }
    const makeHost = () =>
      mockHost({
        settings: { livePollSeconds: 10 },
        storage: { [PRICING_STORAGE_KEY]: freshPricingCache },
        handlers: {
          'workspace.list': () => ({ workspaces: [], truncated: false }),
          'workspace.readContext': () => ({ branch: 'main', displayName: 'main', terminals: [] }),
          'agents.list': () => ({ agents: [] }),
          'statusBar.update': () => ({ ok: true })
        }
      })

    try {
      // Subcase A: Cold-start timer fires automatically and publishes recovered official quota
      {
        let calls = 0
        workerModule.setQuotaEngineOptionsForTests({
          warmupRetryDelaysMs: [35, 80, 120],
          execCli: async () => {
            calls++
            return makeColdStartPayload({
              baseTimeMs: t0,
              codexReady: true,
              antigravityReady: calls >= 2,
              antigravityUpdatedAt: calls >= 2 ? t0 + 50 : 0
            })
          }
        })
        const worker = await mountWorker(workerModule, { host: makeHost() })
        try {
          await new Promise((r) => setTimeout(r, 140))
          assert.equal(calls, 2, 'Expected initial fetch + 1 warmup retry to recover')
          const snap = await worker.request('dashboard.get', { forceScan: false })
          const ag = snap.quotas?.providers.find((p) => p.provider === 'antigravity')
          assert.equal(ag?.status, 'ok')
          assert.equal(ag?.officialQuotaAvailable, true)
          assert.equal(ag?.pools.length, 2)
        } finally {
          await worker.deactivate()
          workerModule.setQuotaEngineOptionsForTests(null)
        }
      }

      // Subcase B: Disabling Antigravity in settings cancels quotaWarmupTimer with zero stray execCli calls or publishes
      {
        let calls = 0
        let capturedApi: OrcaWorkerApi | null = null
        workerModule.setQuotaEngineOptionsForTests({
          warmupRetryDelaysMs: [120, 160, 200],
          execCli: async () => {
            calls++
            return makeColdStartPayload({
              baseTimeMs: t0,
              codexReady: true,
              antigravityReady: false,
              antigravityUpdatedAt: 0
            })
          }
        })
        const wrappedWorker = {
          ...workerModule,
          default: async (orca: OrcaWorkerApi) => {
            capturedApi = orca
            return await workerModule.default(orca)
          }
        }
        const worker = await mountWorker(wrappedWorker, { host: makeHost() })
        try {
          // Wait for initial cold-start fetch and Phase 1 to complete so the 120ms warmup timer is armed
          await worker.request('dashboard.get', { forceScan: false })
          await new Promise((r) => setTimeout(r, 20))
          assert.equal(calls, 1)
          assert.ok(capturedApi)
          await capturedApi!.settings.set('enableAntigravity', false)
          // Let async settings.onDidChange (loadSettings + syncQuotaWarmupTimer + computeAndPublish(true)) complete
          await new Promise((r) => setTimeout(r, 25))
          const afterDisableSnap = await worker.request('dashboard.get', { forceScan: false })
          assert.equal(afterDisableSnap.disabledAgents?.includes('antigravity'), true)
          const postsAfterDisable = worker.posts.length
          // Wait well past the old 120ms warmup delay -> zero stray execCli calls AND zero stray timer publishes!
          await new Promise((r) => setTimeout(r, 180))
          assert.equal(calls, 1, 'Disabling Antigravity must cancel quotaWarmupTimer without stray execCli calls')
          assert.equal(
            worker.posts.length,
            postsAfterDisable,
            'Disabling Antigravity must cancel quotaWarmupTimer without stray dashboard.updated publishes'
          )
          assert.deepEqual(worker.refusals, [])
        } finally {
          await worker.deactivate()
          workerModule.setQuotaEngineOptionsForTests(null)
        }
      }

      // Subcase C: Calling deactivate() while quotaWarmupTimer is armed cancels it cleanly with zero stray calls
      {
        let calls = 0
        workerModule.setQuotaEngineOptionsForTests({
          warmupRetryDelaysMs: [60, 100, 140],
          execCli: async () => {
            calls++
            return makeColdStartPayload({
              baseTimeMs: t0,
              codexReady: true,
              antigravityReady: false,
              antigravityUpdatedAt: 0
            })
          }
        })
        const worker = await mountWorker(workerModule, { host: makeHost() })
        try {
          await new Promise((r) => setTimeout(r, 25))
          assert.equal(calls, 1)
          await worker.deactivate()
          await new Promise((r) => setTimeout(r, 120))
          assert.equal(calls, 1, 'deactivate() must cancel quotaWarmupTimer without stray execCli calls')
          assert.deepEqual(worker.refusals, [])
        } finally {
          workerModule.setQuotaEngineOptionsForTests(null)
        }
      }
    } finally {
      globalThis.fetch = prevFetch
      workerModule.setWorktreePsRunnerForTests(null)
      if (prevHome === undefined) delete process.env.TOKEN_PULSE_HOME_DIR
      else process.env.TOKEN_PULSE_HOME_DIR = prevHome
      if (prevOrca === undefined) delete process.env.TOKEN_PULSE_ORCA_DATA_DIR
      else process.env.TOKEN_PULSE_ORCA_DATA_DIR = prevOrca
      fs.rmSync(tmpHome, { recursive: true, force: true })
    }
  })

  test('9. I-1: per-provider warm-up budgets stay independent across staggered providers, early refresh(false), and mid-warmup account switches', async () => {
    const t0 = 1_800_000_000_000

    // Subcase A: Antigravity exhausts retries while Codex is ok; then Claude is enabled and enters warm-up -> Claude gets its own full 3-retry budget
    {
      let claudeReady = false
      const engine = new QuotaEngine({
        ttlMs: 5 * 60_000,
        warmupRetryDelaysMs: [12_000, 18_000, 25_000],
        execCli: async () =>
          makeColdStartPayload({
            baseTimeMs: t0,
            codexReady: true,
            antigravityReady: false,
            antigravityUpdatedAt: 0,
            agyInstalled: true,
            claudeReady,
            claudeError: null,
            claudeUpdatedAt: 0,
            claudeAccounts: [{ id: 'cl-1', email: 'claude@example.com', authKind: 'oauth' }],
            claudeActiveId: 'cl-1'
          })
      })
      engine.setDisabledProviders(['claude'])

      // Exhaust Antigravity over 1 initial + 3 retries
      await engine.refresh(false, t0)
      await engine.refresh(false, t0 + 12_000)
      await engine.refresh(false, t0 + 30_000)
      const agExhausted = await engine.refresh(false, t0 + 55_000)
      assert.equal(agExhausted.providers.find((p) => p.provider === 'antigravity')?.status, 'unavailable')
      assert.equal(engine.getNextWarmupDelayMs(t0 + 55_000), null)

      // Now enable Claude at t0 + 60s -> Claude MUST get its own full 12s -> 18s -> 25s retry budget
      engine.setDisabledProviders([])
      const tc0 = t0 + 60_000
      assert.equal(engine.needsRefresh(tc0), true)
      const c0 = await engine.refresh(false, tc0)
      assert.equal(c0.providers.find((p) => p.provider === 'antigravity')?.status, 'unavailable')
      assert.equal(c0.providers.find((p) => p.provider === 'claude')?.status, 'loading')
      assert.equal(engine.getNextWarmupDelayMs(tc0), 12_000)

      const c1 = await engine.refresh(false, tc0 + 12_000)
      assert.equal(c1.providers.find((p) => p.provider === 'claude')?.status, 'loading')
      assert.equal(engine.getNextWarmupDelayMs(tc0 + 12_000), 18_000)

      const c2 = await engine.refresh(false, tc0 + 30_000)
      assert.equal(c2.providers.find((p) => p.provider === 'claude')?.status, 'loading')
      assert.equal(engine.getNextWarmupDelayMs(tc0 + 30_000), 25_000)

      // Recover Claude on its 3rd retry
      claudeReady = true
      const c3 = await engine.refresh(false, tc0 + 55_000)
      assert.equal(c3.providers.find((p) => p.provider === 'claude')?.status, 'ok')
      assert.equal(engine.getNextWarmupDelayMs(tc0 + 55_000), null)
    }

    // Subcase B: While Antigravity is waiting for +12s, enabling Claude triggers refresh(false) at +2s -> Antigravity MUST NOT burn an attempt early
    {
      const engine = new QuotaEngine({
        ttlMs: 5 * 60_000,
        warmupRetryDelaysMs: [12_000, 18_000, 25_000],
        execCli: async () =>
          makeColdStartPayload({
            baseTimeMs: t0,
            codexReady: true,
            antigravityReady: false,
            antigravityUpdatedAt: 0,
            agyInstalled: true,
            claudeReady: true,
            claudeAccounts: [{ id: 'cl-1', email: 'claude@example.com', authKind: 'oauth' }],
            claudeActiveId: 'cl-1'
          })
      })
      engine.setDisabledProviders(['claude'])

      // t0: Antigravity enters warmup -> attempt 1, scheduled for t0 + 12_000
      await engine.refresh(false, t0)
      assert.equal(engine.getNextWarmupDelayMs(t0), 12_000)

      // t0 + 2_000: enabling Claude triggers an early background refresh(false) while Antigravity is NOT due yet
      engine.setDisabledProviders([])
      await engine.refresh(false, t0 + 2_000)
      // Antigravity MUST still be scheduled for t0 + 12_000 (10_000ms remaining, NOT burned to 18_000ms!)
      assert.equal(engine.getNextWarmupDelayMs(t0 + 2_000), 10_000)

      // At t0 + 12_000: retry #1 advances to 18_000 (proving the +2s refresh did NOT consume attempt #1)
      await engine.refresh(false, t0 + 12_000)
      assert.equal(engine.getNextWarmupDelayMs(t0 + 12_000), 18_000)

      // At t0 + 30_000: retry #2 advances to 25_000
      await engine.refresh(false, t0 + 30_000)
      assert.equal(engine.getNextWarmupDelayMs(t0 + 30_000), 25_000)

      // At t0 + 55_000: retry #3 exhausts cleanly
      const finalSnap = await engine.refresh(false, t0 + 55_000)
      assert.equal(finalSnap.providers.find((p) => p.provider === 'antigravity')?.status, 'unavailable')
      assert.equal(engine.getNextWarmupDelayMs(t0 + 55_000), null)
    }

    // Subcase C: Switching Antigravity account mid-warmup (after 2 attempts) resets Antigravity to a full fresh retry budget
    {
      let activeId = 'ag-1'
      let activeEmail = 'victor@example.com'
      const engine = new QuotaEngine({
        ttlMs: 5 * 60_000,
        warmupRetryDelaysMs: [12_000, 18_000, 25_000],
        execCli: async () =>
          makeColdStartPayload({
            baseTimeMs: t0,
            codexReady: true,
            antigravityReady: false,
            antigravityUpdatedAt: 0,
            agyInstalled: true,
            antigravityAccounts: [{ id: activeId, email: activeEmail, authMethod: 'consumer' }],
            antigravityActiveId: activeId
          })
      })

      await engine.refresh(false, t0) // attempt 1 -> +12s
      assert.equal(engine.getNextWarmupDelayMs(t0), 12_000)
      await engine.refresh(false, t0 + 12_000) // attempt 2 -> +18s
      assert.equal(engine.getNextWarmupDelayMs(t0 + 12_000), 18_000)

      // Switch to ag-2 on retry #2 at t0 + 30s -> MUST reset to full fresh retry budget (12s -> 18s -> 25s -> exhaust)
      activeId = 'ag-2'
      activeEmail = 'other@example.com'
      const sw0 = await engine.refresh(false, t0 + 30_000)
      assert.equal(sw0.providers.find((p) => p.provider === 'antigravity')?.status, 'loading')
      assert.equal(engine.getNextWarmupDelayMs(t0 + 30_000), 12_000)

      const sw1 = await engine.refresh(false, t0 + 42_000)
      assert.equal(sw1.providers.find((p) => p.provider === 'antigravity')?.status, 'loading')
      assert.equal(engine.getNextWarmupDelayMs(t0 + 42_000), 18_000)

      const sw2 = await engine.refresh(false, t0 + 60_000)
      assert.equal(sw2.providers.find((p) => p.provider === 'antigravity')?.status, 'loading')
      assert.equal(engine.getNextWarmupDelayMs(t0 + 60_000), 25_000)

      const sw3 = await engine.refresh(false, t0 + 85_000)
      assert.equal(sw3.providers.find((p) => p.provider === 'antigravity')?.status, 'unavailable')
      assert.equal(engine.getNextWarmupDelayMs(t0 + 85_000), null)
    }

    // Subcase D: Simultaneous Antigravity exhaustion + Claude entry on the same poll, and per-provider catch backoff isolation
    {
      let throwNext = false
      const engine = new QuotaEngine({
        ttlMs: 5 * 60_000,
        warmupRetryDelaysMs: [12_000, 18_000],
        execCli: async () => {
          if (throwNext) throw new Error('Transient CLI error')
          return makeColdStartPayload({
            baseTimeMs: t0,
            codexReady: true,
            antigravityReady: false,
            antigravityUpdatedAt: 0,
            agyInstalled: true,
            claudeReady: false,
            claudeError: null,
            claudeUpdatedAt: 0,
            claudeAccounts: [{ id: 'cl-1', email: 'claude@example.com', authKind: 'oauth' }],
            claudeActiveId: 'cl-1'
          })
        }
      })
      engine.setDisabledProviders(['claude'])
      await engine.refresh(false, t0) // AG attempt 1 -> +12s
      await engine.refresh(false, t0 + 12_000) // AG attempt 2 -> +18s (t0 + 30s)

      // Enable Claude right as Antigravity hits its final poll at t0 + 30s
      engine.setDisabledProviders([])
      const sim = await engine.refresh(false, t0 + 30_000)
      // Antigravity exhausts cleanly while Claude starts fresh at attempt 1 (+12s = t0 + 42s)
      assert.equal(sim.providers.find((p) => p.provider === 'antigravity')?.status, 'unavailable')
      assert.equal(sim.providers.find((p) => p.provider === 'claude')?.status, 'loading')
      assert.equal(engine.getNextWarmupDelayMs(t0 + 30_000), 12_000)

      // Early CLI failure at t0 + 35s (before Claude's t0 + 42s due time) must NOT burn Claude's attempt!
      throwNext = true
      await engine.refresh(true, t0 + 35_000)
      assert.equal(engine.getNextWarmupDelayMs(t0 + 35_000), 7_000)
    }
  })

  test('10. I-2: coalesced concurrent refresh(true) preserves warm-up reset onto an in-flight background refresh(false)', async () => {
    const t0 = 1_800_000_000_000
    let calls = 0
    let releaseDeferred: (() => void) | null = null

    const engine = new QuotaEngine({
      ttlMs: 5 * 60_000,
      warmupRetryDelaysMs: [12_000],
      execCli: async () => {
        calls++
        if (calls === 3) {
          await new Promise<void>((resolve) => {
            releaseDeferred = resolve
          })
        }
        return makeColdStartPayload({
          baseTimeMs: t0,
          codexReady: true,
          antigravityReady: false,
          antigravityUpdatedAt: 0,
          agyInstalled: true
        })
      }
    })

    // Exhaust Antigravity (call 1 initial -> +12s, call 2 retry -> exhausted)
    await engine.refresh(false, t0)
    assert.equal(engine.getNextWarmupDelayMs(t0), 12_000)
    const exhausted = await engine.refresh(false, t0 + 12_000)
    assert.equal(exhausted.providers.find((p) => p.provider === 'antigravity')?.status, 'unavailable')
    assert.equal(engine.getNextWarmupDelayMs(t0 + 12_000), null)

    // After 5m TTL, background refresh(false) starts and stays in-flight (call 3)
    const tTtl = t0 + 12_000 + 5 * 60_000
    const bgPromise = engine.refresh(false, tTtl)
    // User triggers manual refresh(true) while call 3 is still in-flight -> coalesces onto bgPromise
    const manualPromise = engine.refresh(true, tTtl + 100)
    assert.equal(calls, 3, 'Concurrent refresh(true) should coalesce onto inFlight CLI execution')
    assert.ok(releaseDeferred)
    releaseDeferred!()

    const [bgSnap, manualSnap] = await Promise.all([bgPromise, manualPromise])
    // Coalesced refresh(true) MUST have reset warmupExhaustedKeyByProvider and started a fresh warm-up retry!
    assert.equal(bgSnap.providers.find((p) => p.provider === 'antigravity')?.status, 'loading')
    assert.equal(manualSnap.providers.find((p) => p.provider === 'antigravity')?.status, 'loading')
    assert.equal(engine.getNextWarmupDelayMs(tTtl), 12_000)
  })
})
