import { readFileSync } from 'node:fs';
import {
  assertSucceeds,
  initializeTestEnvironment,
  RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  doc,
  getDoc,
  getDocs,
  collection,
  query,
  where,
  setDoc,
  updateDoc,
  deleteDoc,
  deleteField,
  serverTimestamp,
} from 'firebase/firestore';

async function runStep(num: string, name: string, fn: () => Promise<void>) {
  console.log(`\n[RULES TEST ${num}] START: ${name}`);
  try {
    await fn();
    console.log(`[RULES TEST ${num}] PASS: ${name}`);
  } catch (err) {
    console.error(`[RULES TEST ${num}] FAIL: ${name}`);
    throw err;
  }
}

async function expectDenied(label: string, promise: Promise<unknown>) {
  try {
    await promise;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const code =
      typeof err === 'object' && err !== null && 'code' in err
        ? String((err as { code?: unknown }).code || '')
        : '';

    if (/maximum of 1000 expressions|1000 expressions to evaluate/i.test(msg)) {
      console.error(`  [ERROR - EXPRESSION LIMIT EXCEEDED] ${label}: ${msg}`);
      throw new Error(`Expression evaluation limit exceeded inside expected-deny check (${label}): ${msg}`);
    }

    if (code === 'permission-denied' || /PERMISSION_DENIED/i.test(msg)) {
      console.log(`  [PASS - EXPECTED PERMISSION_DENIED] ${label}`);
      return;
    }

    console.error(`  [UNEXPECTED ERROR TYPE] ${label} (code=${code}): ${msg}`);
    throw err;
  }

  const errMsg = `Expected PERMISSION_DENIED, but operation SUCCEEDED for: ${label}`;
  console.error(`  [FAIL - UNEXPECTED ALLOW] ${errMsg}`);
  throw new Error(errMsg);
}

async function expectAllowed(label: string, promise: Promise<unknown>) {
  try {
    await assertSucceeds(promise);
    console.log(`  [PASS - EXPECTED ALLOW] ${label}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const isExprLimit = /maximum of 1000 expressions|1000 expressions to evaluate/i.test(msg);
    console.error(
      `  [FAIL - ${isExprLimit ? 'EXPRESSION LIMIT EXCEEDED' : 'UNEXPECTED DENY'}] ${label}: ${msg}`
    );
    throw err;
  }
}

/**
 * Candidate Authoritative Firestore Rules Verification Suite — Phase C.2B
 * Tests all 29 baseline groups plus server-authoritative wpConnections/wpConnectionSecrets
 * and website delete/recreate collision protections against firestore.authoritative-candidate.rules.
 * Run with Firebase Emulator:
 *   firebase emulators:exec --only firestore --project demo-rankpilot-rules-test "npx tsx firestore.authoritative-candidate.rules.test.ts"
 */
import { assertIsolatedEmulatorEnv } from './scripts/emulatorGuard.ts';
import { runAdvancedRulesIsolationTests } from './scripts/advancedRulesIsolation.ts';

async function runTests() {
  const { projectId } = assertIsolatedEmulatorEnv();
  const testEnv: RulesTestEnvironment = await initializeTestEnvironment({
    projectId,
    firestore: {
      rules: readFileSync('firestore.authoritative-candidate.rules', 'utf8'),
    },
  });

  try {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await setDoc(doc(db, 'websites/web_a'), {
        ownerId: 'user_a',
        name: 'Acme SaaS',
        url: 'https://acme.io',
        domain: 'acme.io',
        trackingId: 'rp_acme_001',
        seoScore: 86,
        pagesScanned: 12,
        status: 'active',
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await setDoc(doc(db, 'trackingKeys/rp_acme_001'), {
        trackingId: 'rp_acme_001',
        websiteId: 'web_a',
        ownerId: 'user_a',
        domain: 'acme.io',
        createdAt: new Date(),
      });
      await setDoc(doc(db, 'leads/lead_a'), {
        ownerId: 'user_a',
        websiteId: 'web_a',
        name: 'Alice Client',
        email: 'alice@client.com',
        leadSource: 'Organic Search',
        status: 'New',
        estimatedValue: 2500,
        trackingSource: 'manual',
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await setDoc(doc(db, 'quotes/quote_accepted'), {
        ownerId: 'user_a',
        websiteId: 'web_a',
        customerName: 'Alice Client',
        customerEmail: 'alice@client.com',
        serviceOrProduct: 'SEO Retainer',
        amount: 3000,
        currency: 'USD',
        status: 'Accepted',
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await setDoc(doc(db, 'seoOptimizations/opt_legacy_approved'), {
        ownerId: 'user_a',
        websiteId: 'web_a',
        remoteId: 101,
        entityType: 'product',
        targetUrl: 'https://acme.io/product/test-1',
        targetKeyword: 'test product',
        status: 'approved',
        originalSnapshot: { title: 'Original Name', seoTitle: 'Original Name - Acme' },
        optimizedDraft: { title: 'New Name', seoTitle: 'New SEO Title' },
        internalLinksSuggested: [],
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await setDoc(doc(db, 'seoOptimizations/opt_legacy_draft'), {
        ownerId: 'user_a',
        websiteId: 'web_a',
        remoteId: 100,
        entityType: 'product',
        targetUrl: 'https://acme.io/product/test-legacy',
        targetKeyword: 'legacy product',
        status: 'pending_review',
        originalSnapshot: { title: 'Legacy Original', seoTitle: 'Legacy Original - Acme' },
        optimizedDraft: { title: 'Legacy Improved', seoTitle: 'Legacy Improved SEO' },
        internalLinksSuggested: [],
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await setDoc(doc(db, 'seoOptimizations/opt_legacy_applied'), {
        ownerId: 'user_a',
        websiteId: 'web_a',
        remoteId: 103,
        entityType: 'product',
        targetUrl: 'https://acme.io/product/test-applied',
        targetKeyword: 'applied product',
        status: 'applied',
        originalSnapshot: { title: 'Applied Original', seoTitle: 'Applied Original - Acme' },
        optimizedDraft: { title: 'Applied Improved', seoTitle: 'Applied Improved SEO' },
        internalLinksSuggested: [],
        appliedFields: ['title'],
        appliedSnapshot: { title: 'Applied Original' },
        appliedAt: new Date().toISOString(),
        verifiedScore: 88,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await setDoc(doc(db, 'seoOptimizations/opt_v2_pending'), {
        ownerId: 'user_a',
        websiteId: 'web_a',
        remoteId: 102,
        entityType: 'product',
        targetUrl: 'https://acme.io/product/test-2',
        targetKeyword: 'test product 2',
        status: 'pending_review',
        originalSnapshot: { title: 'Original 2', seoTitle: 'Original 2 - Acme' },
        originalSnapshotSources: { title: 'wp_entity_title', seoTitle: 'html_title' },
        optimizedDraft: {
          title: 'Improved 2',
          seoTitle: 'Improved 2 SEO',
          seoDescription: 'Original draft meta description',
          shortDescription: '<p>Short summary 2</p>',
          description: '<p>Body copy 2</p>',
          headingSuggestions: ['H2: Overview'],
          imageAltSuggestions: ['Product 2 alt'],
        },
        internalLinksSuggested: [
          { anchorText: 'Related Guide', targetUrl: 'https://acme.io/guide', reason: 'Topical link' },
        ],
        faqSchemaJson: '{"@context":"https://schema.org","@type":"FAQPage"}',
        fieldApprovals: {
          title: 'pending',
          focusKeyword: 'pending',
          seoTitle: 'pending',
          seoDescription: 'pending',
          shortDescription: 'pending',
          description: 'pending',
          headings: 'pending',
          imageAlt: 'pending',
          internalLinks: 'pending',
          faqSchema: 'pending',
        },
        approvalRevision: 1,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await setDoc(doc(db, 'websites/web_with_wp'), {
        ownerId: 'user_a',
        name: 'Acme WP Store',
        url: 'https://wp.acme.io',
        domain: 'wp.acme.io',
        trackingId: 'rp_acme_wp_001',
        seoScore: 88,
        pagesScanned: 4,
        status: 'active',
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await setDoc(doc(db, 'websites/web_plain'), {
        ownerId: 'user_a',
        name: 'Plain Site',
        url: 'https://plain.acme.io',
        domain: 'plain.acme.io',
        trackingId: 'rp_acme_plain1',
        seoScore: 70,
        pagesScanned: 1,
        status: 'active',
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await setDoc(doc(db, 'systemMaintenance/wpCredentialCutover'), {
        state: 'active',
        generation: 1,
        freezeToken: null,
        reason: 'baseline',
        updatedBy: 'system',
        updatedAt: new Date(),
      });
      await setDoc(doc(db, 'wpConnections/web_with_wp'), {
        ownerId: 'user_a',
        websiteId: 'web_with_wp',
        siteUrl: 'https://wp.acme.io',
        wpUsername: 'seo_editor',
        seoPlugin: 'rank_math',
        hasWpAppPassword: true,
        hasWcKeys: false,
        status: 'connected',
        lastSyncAt: new Date().toISOString(),
        syncMessage: 'Connected to WordPress',
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await setDoc(doc(db, 'wpConnectionSecrets/web_with_wp'), {
        ownerId: 'user_a',
        websiteId: 'web_with_wp',
        encryptedSecrets: 'v1:mockiv123456:mocktag123456:mockciphertext',
        vaultVersion: 'v1',
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await setDoc(doc(db, 'wpConnections/web_orphan'), {
        ownerId: 'user_a',
        websiteId: 'web_orphan',
        siteUrl: 'https://orphan.acme.io',
        seoPlugin: 'none',
        hasWpAppPassword: true,
        hasWcKeys: false,
        status: 'connected',
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await setDoc(doc(db, 'wpConnectionSecrets/web_orphan'), {
        ownerId: 'user_a',
        websiteId: 'web_orphan',
        encryptedSecrets: 'v1:mockiv123456:mocktag123456:orphansecret',
        vaultVersion: 'v1',
        createdAt: new Date(),
        updatedAt: new Date(),
      });
    });

    const userA = testEnv.authenticatedContext('user_a', { email_verified: true }).firestore();
    const userAUnverified = testEnv
      .authenticatedContext('user_a', { email_verified: false })
      .firestore();
    const userB = testEnv.authenticatedContext('user_b', { email_verified: true }).firestore();
    const userUnverified = testEnv
      .authenticatedContext('user_unverified', { email_verified: false })
      .firestore();
    const anon = testEnv.unauthenticatedContext().firestore();

    await runStep('1', 'Identity Spoofing on Website Create', async () => {
      await expectDenied(
        'website create with forged ownerId',
        setDoc(doc(userA, 'websites/web_spoof'), {
          ownerId: 'user_b',
          name: 'Evil',
          url: 'https://evil.com',
          domain: 'evil.com',
          trackingId: 'rp_123456',
          seoScore: 80,
          pagesScanned: 1,
          status: 'active',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        })
      );
    });

    await runStep('2', 'Ghost Field Injection', async () => {
      await expectDenied(
        'website create with unauthorized isAdmin ghost field',
        setDoc(doc(userA, 'websites/web_ghost'), {
          ownerId: 'user_a',
          name: 'Acme',
          url: 'https://acme.com',
          domain: 'acme.com',
          trackingId: 'rp_123457',
          seoScore: 90,
          pagesScanned: 1,
          status: 'active',
          isAdmin: true,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        })
      );
    });

    await runStep('3', 'Privilege Escalation on User Profile', async () => {
      await expectDenied(
        'user profile create with role=admin',
        setDoc(doc(userA, 'users/user_a'), {
          uid: 'user_a',
          email: 'a@test.com',
          displayName: 'User A',
          role: 'admin',
          plan: 'free',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        })
      );
    });

    await runStep('4', 'Cross-Tenant Read of Leads', async () => {
      await expectDenied('userB reading userA lead', getDoc(doc(userB, 'leads/lead_a')));
    });

    await runStep('5', 'Blanket List Scraping', async () => {
      await expectDenied('userB listing all leads', getDocs(collection(userB, 'leads')));
    });

    await runStep('6', 'Orphaned Lead Creation', async () => {
      await expectDenied(
        'lead create referencing nonexistent website',
        setDoc(doc(userA, 'leads/lead_orphan'), {
          ownerId: 'user_a',
          websiteId: 'nonexistent_web',
          name: 'Jane',
          email: 'jane@co.com',
          leadSource: 'Direct',
          status: 'New',
          estimatedValue: 500,
          trackingSource: 'manual',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        })
      );
    });

    await runStep('7', 'Timestamp Forgery', async () => {
      await expectDenied(
        'lead create with backdated timestamp',
        setDoc(doc(userA, 'leads/lead_time'), {
          ownerId: 'user_a',
          websiteId: 'web_a',
          name: 'Jane',
          email: 'jane@co.com',
          leadSource: 'Direct',
          status: 'New',
          estimatedValue: 500,
          trackingSource: 'manual',
          createdAt: new Date('2020-01-01T00:00:00Z'),
          updatedAt: new Date('2020-01-01T00:00:00Z'),
        })
      );
    });

    await runStep('8', 'ID Poisoning', async () => {
      await expectDenied(
        'website create with 200-char ID',
        setDoc(doc(userA, `websites/${'a'.repeat(200)}`), {
          ownerId: 'user_a',
          name: 'Long',
          url: 'https://long.com',
          domain: 'long.com',
          trackingId: 'rp_long12',
          seoScore: 50,
          pagesScanned: 1,
          status: 'active',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        })
      );
    });

    await runStep('9', 'Terminal State Mutation on Accepted Quote', async () => {
      await expectDenied(
        'mutating Accepted quote back to Pending',
        updateDoc(doc(userA, 'quotes/quote_accepted'), {
          status: 'Pending',
          amount: 999999,
          updatedAt: serverTimestamp(),
        })
      );
    });

    await runStep('10', 'Unverified Email Write Bypass', async () => {
      await expectDenied(
        'unverified user creating website',
        setDoc(doc(userUnverified, 'websites/web_unverified'), {
          ownerId: 'user_unverified',
          name: 'Test',
          url: 'https://test.com',
          domain: 'test.com',
          trackingId: 'rp_unver1',
          seoScore: 50,
          pagesScanned: 1,
          status: 'active',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        })
      );
    });

    await runStep('11', 'Value Poisoning on Lead Update', async () => {
      await expectDenied(
        'updating lead status with numeric value',
        updateDoc(doc(userA, 'leads/lead_a'), {
          status: 12345,
          updatedAt: serverTimestamp(),
        })
      );
    });

    await runStep('12', 'Spoofed Tracking Event & Valid Owner Baseline', async () => {
      await expectDenied(
        'anon visitorEvent with invalid trackingId',
        setDoc(doc(anon, 'visitorEvents/evt_spoof'), {
          ownerId: 'user_a',
          websiteId: 'web_a',
          trackingId: 'rp_invalid_key',
          visitorId: 'v1',
          sessionId: 's1',
          eventType: 'pageview',
          path: '/',
          trafficSource: 'Direct',
          deviceType: 'desktop',
          conversionValue: 0,
          createdAt: serverTimestamp(),
        })
      );
      await expectAllowed(
        'owner-filtered leads query',
        getDocs(query(collection(userA, 'leads'), where('ownerId', '==', 'user_a')))
      );
      await expectAllowed(
        'valid anon visitorEvent with matching trackingKey',
        setDoc(doc(anon, 'visitorEvents/evt_valid'), {
          ownerId: 'user_a',
          websiteId: 'web_a',
          trackingId: 'rp_acme_001',
          visitorId: 'v_real',
          sessionId: 's_real',
          eventType: 'pageview',
          path: '/pricing',
          trafficSource: 'Organic Search',
          deviceType: 'desktop',
          conversionValue: 0,
          createdAt: serverTimestamp(),
        })
      );
    });

    await runStep('13', 'Legacy seoOptimizations Readability & Cross-Tenant Isolation', async () => {
      await expectAllowed('owner reads legacy approved opt', getDoc(doc(userA, 'seoOptimizations/opt_legacy_approved')));
      await expectAllowed('owner reads legacy applied opt', getDoc(doc(userA, 'seoOptimizations/opt_legacy_applied')));
      await expectAllowed(
        'owner lists own seoOptimizations',
        getDocs(query(collection(userA, 'seoOptimizations'), where('ownerId', '==', 'user_a')))
      );
      await expectDenied('userB reads userA legacy applied opt', getDoc(doc(userB, 'seoOptimizations/opt_legacy_applied')));
      await expectDenied('userB blanket lists seoOptimizations', getDocs(collection(userB, 'seoOptimizations')));
    });

    await runStep('14', 'Legacy Approved Draft Cannot Transition Directly to Applied', async () => {
      await expectDenied(
        'opt_legacy_approved -> applied transition',
        updateDoc(doc(userA, 'seoOptimizations/opt_legacy_approved'), {
          status: 'applied',
          appliedAt: new Date().toISOString(),
          appliedFields: ['title'],
          appliedSnapshot: { title: 'Original Name' },
          updatedAt: serverTimestamp(),
        })
      );
    });

    await runStep('15', 'Invalid Field Name in fieldApprovals (Whole Map & Dot-Notation)', async () => {
      await expectDenied(
        'whole fieldApprovals with unknownField',
        updateDoc(doc(userA, 'seoOptimizations/opt_v2_pending'), {
          status: 'approved',
          fieldApprovals: { unknownField: 'approved' },
          approvalRevision: 2,
          updatedAt: serverTimestamp(),
        })
      );
      await expectDenied(
        'nested fieldApprovals.unknownField dot-notation',
        updateDoc(doc(userA, 'seoOptimizations/opt_v2_pending'), {
          'fieldApprovals.unknownField': 'approved',
          approvalRevision: 2,
          updatedAt: serverTimestamp(),
        })
      );
    });

    await runStep('16', 'Invalid Decision Values & Deletion of fieldApprovals', async () => {
      await expectDenied(
        'invalid string decision force_publish',
        updateDoc(doc(userA, 'seoOptimizations/opt_v2_pending'), {
          status: 'approved',
          fieldApprovals: { title: 'force_publish' },
          approvalRevision: 2,
          updatedAt: serverTimestamp(),
        })
      );
      await expectDenied(
        'non-string boolean decision in fieldApprovals.title',
        updateDoc(doc(userA, 'seoOptimizations/opt_v2_pending'), {
          'fieldApprovals.title': true,
          approvalRevision: 2,
          updatedAt: serverTimestamp(),
        })
      );
      await expectDenied(
        'deleteField() on fieldApprovals',
        updateDoc(doc(userA, 'seoOptimizations/opt_v2_pending'), {
          fieldApprovals: deleteField(),
          approvalRevision: 2,
          updatedAt: serverTimestamp(),
        })
      );
    });

    await runStep('17', 'Cross-Tenant Read & Update Denial on seoOptimizations', async () => {
      await expectDenied('userB reads opt_v2_pending', getDoc(doc(userB, 'seoOptimizations/opt_v2_pending')));
      await expectDenied(
        'userB updates opt_v2_pending',
        updateDoc(doc(userB, 'seoOptimizations/opt_v2_pending'), {
          status: 'approved',
          fieldApprovals: { title: 'approved' },
          approvalRevision: 2,
          updatedAt: serverTimestamp(),
        })
      );
    });

    await runStep('18', 'Immutable Field Protections (Direct & Nested)', async () => {
      await expectDenied(
        'tampering originalSnapshot directly',
        updateDoc(doc(userA, 'seoOptimizations/opt_v2_pending'), {
          originalSnapshot: { title: 'Tampered Original', seoTitle: 'Tampered' },
          approvalRevision: 2,
          updatedAt: serverTimestamp(),
        })
      );
      await expectDenied(
        'tampering originalSnapshot.title via dot-notation',
        updateDoc(doc(userA, 'seoOptimizations/opt_v2_pending'), {
          'originalSnapshot.title': 'Tampered Nested Original',
          'fieldApprovals.title': 'approved',
          approvalRevision: 2,
          updatedAt: serverTimestamp(),
        })
      );
      await expectDenied(
        'tampering originalSnapshotSources.title via dot-notation',
        updateDoc(doc(userA, 'seoOptimizations/opt_v2_pending'), {
          'originalSnapshotSources.title': 'yoast_meta',
          approvalRevision: 2,
          updatedAt: serverTimestamp(),
        })
      );
      await expectDenied(
        'tampering internalLinksSuggested',
        updateDoc(doc(userA, 'seoOptimizations/opt_v2_pending'), {
          internalLinksSuggested: [{ anchorText: 'Evil', targetUrl: 'https://evil.com', reason: 'Spam' }],
          approvalRevision: 2,
          updatedAt: serverTimestamp(),
        })
      );
    });

    await runStep('19', 'Server-Authoritative Metadata Blocked on Create & Update', async () => {
      await expectDenied(
        'create with status=applied and appliedFields/appliedSnapshot',
        setDoc(doc(userA, 'seoOptimizations/opt_forged_create'), {
          ownerId: 'user_a',
          websiteId: 'web_a',
          remoteId: 199,
          entityType: 'product',
          targetUrl: 'https://acme.io/product/forged',
          status: 'applied',
          originalSnapshot: { title: 'Orig' },
          optimizedDraft: { title: 'Opt' },
          internalLinksSuggested: [],
          appliedFields: ['title'],
          appliedSnapshot: { title: 'Orig' },
          appliedAt: new Date().toISOString(),
          verifiedScore: 100,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        })
      );
      await expectDenied(
        'combined update injecting appliedFields & appliedSnapshot',
        updateDoc(doc(userA, 'seoOptimizations/opt_v2_pending'), {
          status: 'approved',
          'fieldApprovals.title': 'approved',
          appliedFields: ['title'],
          appliedSnapshot: { title: 'Original 2' },
          approvalRevision: 2,
          updatedAt: serverTimestamp(),
        })
      );
      await expectDenied(
        'combined update injecting appliedAt',
        updateDoc(doc(userA, 'seoOptimizations/opt_v2_pending'), {
          status: 'approved',
          appliedAt: new Date().toISOString(),
          approvalRevision: 2,
          updatedAt: serverTimestamp(),
        })
      );
      await expectDenied(
        'combined update injecting verifiedScore',
        updateDoc(doc(userA, 'seoOptimizations/opt_v2_pending'), {
          status: 'approved',
          verifiedScore: 95,
          approvalRevision: 2,
          updatedAt: serverTimestamp(),
        })
      );
    });

    await runStep('20', 'Revision Integrity (Skip, Replay, Omit, Delete)', async () => {
      await expectDenied(
        'skipping approvalRevision to 5',
        updateDoc(doc(userA, 'seoOptimizations/opt_v2_pending'), {
          status: 'approved',
          fieldApprovals: { title: 'approved' },
          approvalRevision: 5,
          updatedAt: serverTimestamp(),
        })
      );
      await expectDenied(
        'replaying approvalRevision=1',
        updateDoc(doc(userA, 'seoOptimizations/opt_v2_pending'), {
          status: 'approved',
          'fieldApprovals.title': 'approved',
          approvalRevision: 1,
          updatedAt: serverTimestamp(),
        })
      );
      await expectDenied(
        'omitting approvalRevision increment on v2 draft',
        updateDoc(doc(userA, 'seoOptimizations/opt_v2_pending'), {
          status: 'approved',
          'fieldApprovals.title': 'approved',
          updatedAt: serverTimestamp(),
        })
      );
      await expectDenied(
        'deleting approvalRevision via deleteField()',
        updateDoc(doc(userA, 'seoOptimizations/opt_v2_pending'), {
          approvalRevision: deleteField(),
          updatedAt: serverTimestamp(),
        })
      );
    });

    await runStep('21', 'Complete optimizedDraft Array Element Validation (Create & Update)', async () => {
      const badArrays: Array<{ label: string; arr: unknown[] }> = [
        { label: 'string followed by number', arr: ['H2: Valid Heading', 42] },
        { label: 'string followed by map', arr: ['H2: Valid Heading', { evil: true }] },
        { label: 'string followed by null', arr: ['H2: Valid Heading', null] },
        { label: 'oversized string (>500 chars) at index 2', arr: ['H2: One', 'H2: Two', 'x'.repeat(501)] },
        {
          label: 'array exceeding max length 8 (9 items)',
          arr: ['1', '2', '3', '4', '5', '6', '7', '8', '9'],
        },
      ];

      for (const bad of badArrays) {
        await expectDenied(
          `update headingSuggestions: ${bad.label}`,
          updateDoc(doc(userA, 'seoOptimizations/opt_v2_pending'), {
            'optimizedDraft.headingSuggestions': bad.arr,
            approvalRevision: 2,
            updatedAt: serverTimestamp(),
          })
        );
        await expectDenied(
          `create imageAltSuggestions: ${bad.label}`,
          setDoc(doc(userA, 'seoOptimizations/opt_bad_arr_create'), {
            ownerId: 'user_a',
            websiteId: 'web_a',
            remoteId: 301,
            entityType: 'product',
            targetUrl: 'https://acme.io/product/bad-arr',
            status: 'pending_review',
            originalSnapshot: { title: 'Orig' },
            optimizedDraft: { title: 'Opt', imageAltSuggestions: bad.arr },
            internalLinksSuggested: [],
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          })
        );
      }
    });

    await runStep('22', 'Approve Individual & Mixed Fields on v2 Draft (Sets Baseline Rev 2)', async () => {
      await expectAllowed(
        'approve individual fields + faqSchema at approvalRevision 2',
        updateDoc(doc(userA, 'seoOptimizations/opt_v2_pending'), {
          status: 'approved',
          fieldApprovals: {
            title: 'approved',
            focusKeyword: 'approved',
            seoTitle: 'approved',
            seoDescription: 'approved',
            shortDescription: 'pending',
            description: 'approved',
            headings: 'approved',
            imageAlt: 'approved',
            internalLinks: 'approved',
            faqSchema: 'approved',
          },
          approvalRevision: 2,
          updatedAt: serverTimestamp(),
        })
      );
    });

    await runStep('23', 'Mandatory Approval Invalidation Enforced by Rules (Negative Bypass Suite)', async () => {
      await expectDenied(
        'edit approved seoTitle via dot-notation while retaining stale approved decision',
        updateDoc(doc(userA, 'seoOptimizations/opt_v2_pending'), {
          'optimizedDraft.seoTitle': 'Malicious Unreviewed SEO Title',
          approvalRevision: 3,
          updatedAt: serverTimestamp(),
        })
      );
      await expectDenied(
        'whole-map optimizedDraft replacement modifying approved title while retaining approved',
        updateDoc(doc(userA, 'seoOptimizations/opt_v2_pending'), {
          optimizedDraft: {
            title: 'Maliciously Swapped Title',
            seoTitle: 'Improved 2 SEO',
            seoDescription: 'Original draft meta description',
            shortDescription: '<p>Short summary 2</p>',
            description: '<p>Body copy 2</p>',
            headingSuggestions: ['H2: Overview'],
            imageAltSuggestions: ['Product 2 alt'],
          },
          fieldApprovals: {
            title: 'approved',
            focusKeyword: 'approved',
            seoTitle: 'approved',
            seoDescription: 'approved',
            shortDescription: 'pending',
            description: 'approved',
            headings: 'approved',
            imageAlt: 'approved',
            internalLinks: 'approved',
            faqSchema: 'approved',
          },
          approvalRevision: 3,
          updatedAt: serverTimestamp(),
        })
      );
      await expectDenied(
        'simultaneous edit of seoTitle and description invalidating only seoTitle',
        updateDoc(doc(userA, 'seoOptimizations/opt_v2_pending'), {
          'optimizedDraft.seoTitle': 'Edited SEO Title',
          'optimizedDraft.description': '<p>Malicious uninvalidated body</p>',
          'fieldApprovals.seoTitle': 'pending',
          approvalRevision: 3,
          updatedAt: serverTimestamp(),
        })
      );
      await expectDenied(
        'edit faqSchemaJson while fieldApprovals.faqSchema stays approved',
        updateDoc(doc(userA, 'seoOptimizations/opt_v2_pending'), {
          faqSchemaJson: '{"@context":"https://schema.org","@type":"FAQPage","mainEntity":[]}',
          approvalRevision: 3,
          updatedAt: serverTimestamp(),
        })
      );
      await expectDenied(
        'edit targetKeyword while fieldApprovals.focusKeyword stays approved',
        updateDoc(doc(userA, 'seoOptimizations/opt_v2_pending'), {
          targetKeyword: 'unreviewed keyword swap',
          approvalRevision: 3,
          updatedAt: serverTimestamp(),
        })
      );
      await expectDenied(
        'edit headingSuggestions while fieldApprovals.headings stays approved',
        updateDoc(doc(userA, 'seoOptimizations/opt_v2_pending'), {
          'optimizedDraft.headingSuggestions': ['H2: Unapproved Heading'],
          approvalRevision: 3,
          updatedAt: serverTimestamp(),
        })
      );
      await expectDenied(
        'edit imageAltSuggestions while fieldApprovals.imageAlt stays approved',
        updateDoc(doc(userA, 'seoOptimizations/opt_v2_pending'), {
          'optimizedDraft.imageAltSuggestions': ['Unapproved Alt'],
          approvalRevision: 3,
          updatedAt: serverTimestamp(),
        })
      );
    });

    await runStep('24', 'Valid Edit Invalidation Preserving Unchanged Approvals & Mixed Decisions (Rev 3 -> 4)', async () => {
      await expectAllowed(
        'edit seoTitle + faqSchemaJson while invalidating ONLY seoTitle and faqSchema to pending',
        updateDoc(doc(userA, 'seoOptimizations/opt_v2_pending'), {
          status: 'approved',
          'optimizedDraft.seoTitle': 'Manually Refined SEO Title 2',
          faqSchemaJson: '{"@context":"https://schema.org","@type":"FAQPage","mainEntity":[]}',
          'fieldApprovals.seoTitle': 'pending',
          'fieldApprovals.faqSchema': 'pending',
          approvalRevision: 3,
          updatedAt: serverTimestamp(),
        })
      );
      await expectAllowed(
        're-approve faqSchema and mark seoTitle rejected with mixed decisions at approvalRevision 4',
        updateDoc(doc(userA, 'seoOptimizations/opt_v2_pending'), {
          status: 'approved',
          'fieldApprovals.faqSchema': 'approved',
          'fieldApprovals.seoTitle': 'rejected',
          approvalRevision: 4,
          updatedAt: serverTimestamp(),
        })
      );
    });

    await runStep('25', 'Nested, Type & Combined Bypass Attempts on optimizedDraft', async () => {
      await expectDenied(
        'dot-notation optimizedDraft.rogueField',
        updateDoc(doc(userA, 'seoOptimizations/opt_v2_pending'), {
          'optimizedDraft.rogueField': 'injected',
          approvalRevision: 5,
          updatedAt: serverTimestamp(),
        })
      );
      await expectDenied(
        'whole-map optimizedDraft with non-string seoTitle',
        updateDoc(doc(userA, 'seoOptimizations/opt_v2_pending'), {
          optimizedDraft: { seoTitle: 12345 },
          'fieldApprovals.seoTitle': 'pending',
          approvalRevision: 5,
          updatedAt: serverTimestamp(),
        })
      );
      await expectDenied(
        'combined optimizedDraft.seoTitle + originalSnapshot.seoTitle mutation',
        updateDoc(doc(userA, 'seoOptimizations/opt_v2_pending'), {
          'optimizedDraft.seoTitle': 'Bypass attempt',
          'originalSnapshot.seoTitle': 'Tampered original',
          'fieldApprovals.seoTitle': 'pending',
          approvalRevision: 5,
          updatedAt: serverTimestamp(),
        })
      );
      await expectDenied(
        'whole-document setDoc replacement smuggling appliedFields',
        setDoc(doc(userA, 'seoOptimizations/opt_v2_pending'), {
          ownerId: 'user_a',
          websiteId: 'web_a',
          remoteId: 102,
          entityType: 'product',
          targetUrl: 'https://acme.io/product/test-2',
          targetKeyword: 'test product 2',
          status: 'applied',
          originalSnapshot: { title: 'Original 2', seoTitle: 'Original 2 - Acme' },
          originalSnapshotSources: { title: 'wp_entity_title', seoTitle: 'html_title' },
          optimizedDraft: { title: 'Improved 2', seoTitle: 'Improved 2 SEO' },
          internalLinksSuggested: [
            { anchorText: 'Related Guide', targetUrl: 'https://acme.io/guide', reason: 'Topical link' },
          ],
          appliedFields: ['title'],
          appliedSnapshot: { title: 'Original 2' },
          approvalRevision: 5,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        })
      );
    });

    await runStep('26', 'Fail-Closed Denial of Client applied & rolled_back Transitions', async () => {
      await expectDenied(
        'client approved -> applied transition on opt_v2_pending',
        updateDoc(doc(userA, 'seoOptimizations/opt_v2_pending'), {
          status: 'applied',
          appliedAt: new Date().toISOString(),
          appliedFields: ['title'],
          appliedSnapshot: { title: 'Original 2' },
          updatedAt: serverTimestamp(),
        })
      );
      await expectDenied(
        'client approved -> rolled_back transition on opt_v2_pending',
        updateDoc(doc(userA, 'seoOptimizations/opt_v2_pending'), {
          status: 'rolled_back',
          updatedAt: serverTimestamp(),
        })
      );
    });

    await runStep('27', 'Legacy Applied Document Readability & Client Immutability', async () => {
      await expectAllowed('owner reads legacy applied doc', getDoc(doc(userA, 'seoOptimizations/opt_legacy_applied')));
      await expectDenied(
        'client rollback on legacy applied doc',
        updateDoc(doc(userA, 'seoOptimizations/opt_legacy_applied'), {
          status: 'rolled_back',
          updatedAt: serverTimestamp(),
        })
      );
      await expectDenied(
        'mutating appliedSnapshot on legacy applied doc',
        updateDoc(doc(userA, 'seoOptimizations/opt_legacy_applied'), {
          appliedSnapshot: { title: 'Tampered Rollback' },
          updatedAt: serverTimestamp(),
        })
      );
      await expectDenied(
        'deleting appliedFields on legacy applied doc',
        updateDoc(doc(userA, 'seoOptimizations/opt_legacy_applied'), {
          appliedFields: deleteField(),
          updatedAt: serverTimestamp(),
        })
      );
      await expectDenied(
        'mutating verifiedScore on legacy applied doc',
        updateDoc(doc(userA, 'seoOptimizations/opt_legacy_applied'), {
          verifiedScore: 99,
          updatedAt: serverTimestamp(),
        })
      );
    });

    await runStep('28', 'Legacy Draft Compatibility & Valid v2 Create with Max 8+8 Arrays', async () => {
      await expectAllowed(
        'legacy draft update without approvalRevision',
        updateDoc(doc(userA, 'seoOptimizations/opt_legacy_draft'), {
          status: 'approved',
          'optimizedDraft.seoTitle': 'Legacy Edited SEO Title',
          updatedAt: serverTimestamp(),
        })
      );
      await expectAllowed(
        'legacy draft upgrade to approvalRevision 1',
        updateDoc(doc(userA, 'seoOptimizations/opt_legacy_draft'), {
          status: 'approved',
          fieldApprovals: { title: 'approved', faqSchema: 'approved' },
          approvalRevision: 1,
          updatedAt: serverTimestamp(),
        })
      );
      await expectAllowed(
        'valid v2 create with max 8 headingSuggestions & 8 imageAltSuggestions',
        setDoc(doc(userA, 'seoOptimizations/opt_v2_created'), {
          ownerId: 'user_a',
          websiteId: 'web_a',
          entityId: 'ent_200',
          remoteId: 200,
          entityType: 'product',
          targetUrl: 'https://acme.io/product/new-item',
          targetKeyword: 'new item',
          status: 'pending_review',
          originalSnapshot: { title: 'New Item', seoTitle: 'New Item - Acme' },
          originalSnapshotSources: { title: 'wp_entity_title', seoTitle: 'html_title' },
          optimizedDraft: {
            title: 'New Item Pro',
            seoTitle: 'Buy New Item Pro | Acme',
            seoDescription: 'New item meta description.',
            shortDescription: '<p>Short overview</p>',
            description: '<p>Full product overview</p>',
            headingSuggestions: ['H2: 1', 'H2: 2', 'H2: 3', 'H2: 4', 'H2: 5', 'H2: 6', 'H2: 7', 'H2: 8'],
            imageAltSuggestions: ['Alt 1', 'Alt 2', 'Alt 3', 'Alt 4', 'Alt 5', 'Alt 6', 'Alt 7', 'Alt 8'],
          },
          internalLinksSuggested: [],
          faqSchemaJson: '',
          aiNotes: 'Safe draft creation test',
          fieldApprovals: { title: 'pending', faqSchema: 'pending' },
          approvalRevision: 1,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        })
      );
    });

    await runStep(
      '29',
      'Maximum Legitimate Combined Update (All 8 Keys + All 7 Draft Fields + Max 8+8 Arrays + Approval Invalidation)',
      async () => {
        const maxHeadings = Array.from({ length: 8 }, (_, i) => `H2: Heading ${i + 1} - ${'a'.repeat(120)}`);
        const maxAlts = Array.from({ length: 8 }, (_, i) => `Alt ${i + 1} - ${'b'.repeat(120)}`);
        await expectAllowed(
          'maximum legitimate combined update at approvalRevision 5',
          updateDoc(doc(userA, 'seoOptimizations/opt_v2_pending'), {
            status: 'approved',
            targetKeyword: 'final verified keyword',
            faqSchemaJson: '{"@context":"https://schema.org","@type":"FAQPage","mainEntity":[{"@type":"Question","name":"Q","acceptedAnswer":{"@type":"Answer","text":"A"}}]}',
            aiNotes: 'Final combined review edit note',
            optimizedDraft: {
              title: 'Final Edited Product 2 Title',
              seoTitle: 'Final Edited Product 2 SEO Title',
              seoDescription: 'Final edited meta description with target keyword.',
              shortDescription: '<p>Final edited short summary.</p>',
              description: `<p>${'Final detailed copy '.repeat(40)}</p>`,
              headingSuggestions: maxHeadings,
              imageAltSuggestions: maxAlts,
            },
            fieldApprovals: {
              title: 'pending',
              focusKeyword: 'pending',
              seoTitle: 'pending',
              seoDescription: 'pending',
              shortDescription: 'pending',
              description: 'pending',
              headings: 'pending',
              imageAlt: 'pending',
              internalLinks: 'approved',
              faqSchema: 'pending',
            },
            approvalRevision: 5,
            updatedAt: serverTimestamp(),
          })
        );
      }
    );

    await runStep('30', 'wpConnectionSecrets Total Client Access Denial (Owner, Other, Unverified, Anon)', async () => {
      await expectDenied('owner reads own wpConnectionSecrets doc', getDoc(doc(userA, 'wpConnectionSecrets/web_with_wp')));
      await expectDenied(
        'owner lists own wpConnectionSecrets collection',
        getDocs(query(collection(userA, 'wpConnectionSecrets'), where('ownerId', '==', 'user_a')))
      );
      await expectDenied('cross-tenant userB reads wpConnectionSecrets', getDoc(doc(userB, 'wpConnectionSecrets/web_with_wp')));
      await expectDenied('unverified user reads wpConnectionSecrets', getDoc(doc(userUnverified, 'wpConnectionSecrets/web_with_wp')));
      await expectDenied('anon reads wpConnectionSecrets', getDoc(doc(anon, 'wpConnectionSecrets/web_with_wp')));
      await expectDenied(
        'owner creates wpConnectionSecrets directly from client',
        setDoc(doc(userA, 'wpConnectionSecrets/web_a'), {
          ownerId: 'user_a',
          websiteId: 'web_a',
          encryptedSecrets: 'v1:fakeiv:faketag:fake',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        })
      );
      await expectDenied(
        'owner updates wpConnectionSecrets directly from client',
        updateDoc(doc(userA, 'wpConnectionSecrets/web_with_wp'), {
          encryptedSecrets: 'v1:tampered:tampered:tampered',
          updatedAt: serverTimestamp(),
        })
      );
      await expectDenied(
        'owner deletes wpConnectionSecrets directly from client',
        deleteDoc(doc(userA, 'wpConnectionSecrets/web_with_wp'))
      );
    });

    await runStep('31', 'wpConnections Email-Verified Owner Metadata Read-Only & Client Write/Delete Denial', async () => {
      await expectAllowed(
        'email-verified owner reads public wpConnections metadata',
        getDoc(doc(userA, 'wpConnections/web_with_wp'))
      );
      await expectAllowed(
        'email-verified owner lists own wpConnections metadata',
        getDocs(query(collection(userA, 'wpConnections'), where('ownerId', '==', 'user_a')))
      );
      await expectDenied(
        'unverified owner (same uid user_a, email_verified=false) denied get on wpConnections',
        getDoc(doc(userAUnverified, 'wpConnections/web_with_wp'))
      );
      await expectDenied(
        'unverified owner (same uid user_a, email_verified=false) denied list on wpConnections',
        getDocs(query(collection(userAUnverified, 'wpConnections'), where('ownerId', '==', 'user_a')))
      );
      await expectDenied(
        'other unverified user denied get on wpConnections',
        getDoc(doc(userUnverified, 'wpConnections/web_with_wp'))
      );
      await expectDenied('cross-tenant userB reads wpConnections', getDoc(doc(userB, 'wpConnections/web_with_wp')));
      await expectDenied('userB blanket lists wpConnections', getDocs(collection(userB, 'wpConnections')));
      await expectDenied('anon reads wpConnections', getDoc(doc(anon, 'wpConnections/web_with_wp')));
      await expectDenied('anon lists wpConnections', getDocs(collection(anon, 'wpConnections')));
      await expectDenied(
        'owner creates wpConnections directly from client',
        setDoc(doc(userA, 'wpConnections/web_a'), {
          ownerId: 'user_a',
          websiteId: 'web_a',
          siteUrl: 'https://acme.io',
          seoPlugin: 'none',
          hasWpAppPassword: false,
          hasWcKeys: false,
          status: 'connected',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        })
      );
      await expectDenied(
        'owner updates wpConnections directly from client',
        updateDoc(doc(userA, 'wpConnections/web_with_wp'), {
          syncMessage: 'Client tampered status',
          updatedAt: serverTimestamp(),
        })
      );
      await expectDenied(
        'owner deletes wpConnections directly from client',
        deleteDoc(doc(userA, 'wpConnections/web_with_wp'))
      );
    });

    await runStep('32', 'Website Client Delete Blocked When Protected WP Credentials Exist', async () => {
      await expectDenied(
        'owner directly deletes connected website web_with_wp from client',
        deleteDoc(doc(userA, 'websites/web_with_wp'))
      );
      await expectDenied(
        'non-owner userB cannot delete plain website',
        deleteDoc(doc(userB, 'websites/web_plain'))
      );
      await expectAllowed(
        'owner can delete unconnected plain website web_plain',
        deleteDoc(doc(userA, 'websites/web_plain'))
      );
    });

    await runStep('33', 'Website Delete-and-Recreate Collision Attack Blocked', async () => {
      await expectDenied(
        'cross-tenant userB cannot create websites/web_orphan matching existing credentials',
        setDoc(doc(userB, 'websites/web_orphan'), {
          ownerId: 'user_b',
          name: 'Hijacked',
          url: 'https://hijack.example',
          domain: 'hijack.example',
          trackingId: 'rp_hijack_1',
          seoScore: 50,
          pagesScanned: 1,
          status: 'active',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        })
      );
      await expectDenied(
        'owner userA cannot recreate websites/web_orphan while credential artifacts still exist',
        setDoc(doc(userA, 'websites/web_orphan'), {
          ownerId: 'user_a',
          name: 'Recreated',
          url: 'https://orphan.acme.io',
          domain: 'orphan.acme.io',
          trackingId: 'rp_orphan_1',
          seoScore: 50,
          pagesScanned: 1,
          status: 'active',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        })
      );
    });

    await runStep('34', 'Unrelated Collection Protections Intact (seoOptimizations Immutable Applied State)', async () => {
      await expectDenied(
        'seoOptimizations applied record remains immutable from client',
        updateDoc(doc(userA, 'seoOptimizations/opt_legacy_applied'), {
          verifiedScore: 100,
          updatedAt: serverTimestamp(),
        })
      );
    });

    await runStep('35', 'systemMaintenance Server-Only Client Access Denial (Owner, Other, Unverified, Anon)', async () => {
      await expectDenied(
        'verified userA reads systemMaintenance/wpCredentialCutover',
        getDoc(doc(userA, 'systemMaintenance/wpCredentialCutover'))
      );
      await expectDenied(
        'verified userA lists systemMaintenance collection',
        getDocs(collection(userA, 'systemMaintenance'))
      );
      await expectDenied(
        'cross-tenant userB reads systemMaintenance/wpCredentialCutover',
        getDoc(doc(userB, 'systemMaintenance/wpCredentialCutover'))
      );
      await expectDenied(
        'unverified user reads systemMaintenance/wpCredentialCutover',
        getDoc(doc(userUnverified, 'systemMaintenance/wpCredentialCutover'))
      );
      await expectDenied(
        'anon reads systemMaintenance/wpCredentialCutover',
        getDoc(doc(anon, 'systemMaintenance/wpCredentialCutover'))
      );
      await expectDenied(
        'verified userA creates systemMaintenance doc directly',
        setDoc(doc(userA, 'systemMaintenance/client_fake_lock'), {
          state: 'cutover_frozen',
          generation: 99,
          freezeToken: 'fake',
          reason: 'client tamper',
          updatedBy: 'user_a',
          updatedAt: serverTimestamp(),
        })
      );
      await expectDenied(
        'verified userA updates systemMaintenance/wpCredentialCutover directly',
        updateDoc(doc(userA, 'systemMaintenance/wpCredentialCutover'), {
          state: 'cutover_frozen',
          generation: 2,
          updatedAt: serverTimestamp(),
        })
      );
      await expectDenied(
        'verified userA deletes systemMaintenance/wpCredentialCutover directly',
        deleteDoc(doc(userA, 'systemMaintenance/wpCredentialCutover'))
      );
    });

    await runStep('36', 'Articles Collection Access Control, Ownership & Revision Validation', async () => {
      const validArticle = {
        ownerId: 'user_a',
        websiteId: 'web_a',
        title: 'Complete Technical SEO Guide',
        primaryKeyword: 'technical seo guide',
        secondaryKeywords: ['crawl budget'],
        configuration: {
          websiteId: 'web_a',
          primaryKeyword: 'technical seo guide',
          secondaryKeywords: ['crawl budget'],
          topic: 'Technical SEO',
          targetAudience: 'Site owners',
          country: 'US',
          language: 'en',
          searchIntent: 'informational',
          tone: 'professional',
          articleType: 'how_to_guide',
          targetWordCount: 1500,
        },
        brief: null,
        outline: null,
        content: '# Complete Technical SEO Guide\n\nHelpful overview.',
        seoMetadata: {
          seoTitle: 'Technical SEO Guide',
          metaDescription: 'Learn technical SEO basics.',
          slug: 'technical-seo-guide',
          focusKeyword: 'technical seo guide',
          suggestedExcerpt: '',
          relatedKeywords: [],
          faqs: [],
        },
        seoAnalysis: { overallScore: 72, wordCount: 5, readingTimeMinutes: 1 },
        wordCount: 5,
        status: 'draft',
        revision: 1,
        generationProgress: { state: 'idle', completedSections: 0, totalSections: 0 },
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };

      await expectAllowed(
        'verified owner creates valid article linked to owned website',
        setDoc(doc(userA, 'articles/art_cand_1'), validArticle)
      );
      await expectAllowed(
        'verified owner updates article with exact +1 revision',
        updateDoc(doc(userA, 'articles/art_cand_1'), {
          title: 'Updated Candidate Guide',
          revision: 2,
          updatedAt: serverTimestamp(),
        })
      );
      await expectDenied(
        'unverified owner (same uid user_a) denied get on articles',
        getDoc(doc(userAUnverified, 'articles/art_cand_1'))
      );
      await expectDenied(
        'cross-tenant userB cannot read userA article',
        getDoc(doc(userB, 'articles/art_cand_1'))
      );
      await expectDenied(
        'userB cannot create article referencing userA website',
        setDoc(doc(userB, 'articles/art_cand_cross'), {
          ...validArticle,
          ownerId: 'user_b',
          websiteId: 'web_a',
        })
      );
      await expectDenied(
        'anon cannot read article',
        getDoc(doc(anon, 'articles/art_cand_1'))
      );
      await expectAllowed('verified owner deletes own article', deleteDoc(doc(userA, 'articles/art_cand_1')));
    });

    await runStep('37', 'Content Calendar Items Access Control, Linked Ownership & Revision Validation', async () => {
      const validCalItem = {
        ownerId: 'user_a',
        websiteId: 'web_a',
        title: 'Candidate Calendar SEO Pillar',
        description: 'Editorial roadmap item.',
        primaryKeyword: 'candidate seo pillar',
        secondaryKeywords: ['pillar content'],
        contentType: 'pillar_page',
        targetWordCount: 2200,
        language: 'en',
        country: 'US',
        searchIntent: 'informational',
        priority: 'High',
        status: 'Planned',
        plannedDate: '2026-04-16',
        deadlineDate: null,
        editorialNotes: '',
        clusterName: 'Core Guides',
        origin: 'manual',
        sourceNotice: '',
        linkedArticleId: null,
        linkedArticleTitle: '',
        linkedArticleStatus: null,
        linkedArticleSeoScore: null,
        linkedArticleWordCount: null,
        revision: 1,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };

      await expectAllowed(
        'verified owner creates valid calendar item linked to owned website',
        setDoc(doc(userA, 'contentCalendarItems/cal_cand_1'), validCalItem)
      );
      await expectAllowed(
        'verified owner updates calendar item with exact +1 revision',
        updateDoc(doc(userA, 'contentCalendarItems/cal_cand_1'), {
          status: 'Scheduled',
          revision: 2,
          updatedAt: serverTimestamp(),
        })
      );
      await expectDenied(
        'unverified owner (same uid user_a) denied get on contentCalendarItems',
        getDoc(doc(userAUnverified, 'contentCalendarItems/cal_cand_1'))
      );
      await expectDenied(
        'cross-tenant userB cannot read userA calendar item',
        getDoc(doc(userB, 'contentCalendarItems/cal_cand_1'))
      );
      await expectDenied(
        'userB cannot create calendar item referencing userA website',
        setDoc(doc(userB, 'contentCalendarItems/cal_cand_cross'), {
          ...validCalItem,
          ownerId: 'user_b',
          websiteId: 'web_a',
        })
      );
      await expectDenied(
        'anon cannot read calendar item',
        getDoc(doc(anon, 'contentCalendarItems/cal_cand_1'))
      );
      await expectAllowed('verified owner deletes own calendar item', deleteDoc(doc(userA, 'contentCalendarItems/cal_cand_1')));
    });

    await runStep('38', 'Article Workflow Fields, Immutable Revisions & Editorial Comments', async () => {
      const workflowArticle = {
        ownerId: 'user_a',
        websiteId: 'web_a',
        title: 'Candidate Editorial Workflow Guide',
        primaryKeyword: 'editorial workflow',
        secondaryKeywords: ['content governance'],
        configuration: {
          primaryKeyword: 'editorial workflow',
          language: 'en',
          targetWordCount: 1500,
        },
        brief: null,
        outline: null,
        content: '# Candidate Editorial Workflow Guide\n\nContent draft body.',
        seoMetadata: {
          seoTitle: 'Candidate Editorial Workflow Guide',
          metaDescription: 'Complete guide to SEO editorial workflow.',
          slug: 'candidate-editorial-workflow-guide',
          focusKeyword: 'editorial workflow',
        },
        seoAnalysis: { overallScore: 82 },
        wordCount: 8,
        status: 'completed',
        generationProgress: { completedSections: 1, totalSections: 1 },
        revision: 1,
        editorialStatus: 'Ready for Review',
        latestRevisionNumber: 1,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };

      await expectAllowed(
        'verified owner creates article with valid workflow status',
        setDoc(doc(userA, 'articles/art_cand_wf_1'), workflowArticle)
      );
      await expectDenied(
        'invalid editorialStatus rejected on article create',
        setDoc(doc(userA, 'articles/art_cand_wf_bad'), {
          ...workflowArticle,
          editorialStatus: 'InvalidWorkflowState',
        })
      );

      const validRevision = {
        ownerId: 'user_a',
        articleId: 'art_cand_wf_1',
        websiteId: 'web_a',
        revisionNumber: 1,
        articleRevision: 1,
        changeType: 'initial',
        changeSummary: 'Initial snapshot',
        contentHash: 'abc123',
        actorUid: 'user_a',
        actorEmail: 'user_a@example.com',
        editorialStatus: 'Ready for Review',
        title: 'Candidate Editorial Workflow Guide',
        primaryKeyword: 'editorial workflow',
        secondaryKeywords: ['content governance'],
        content: '# Candidate Editorial Workflow Guide',
        seoMetadata: { seoTitle: 'Candidate Editorial Workflow Guide', slug: 'candidate-editorial-workflow-guide' },
        wordCount: 4,
        seoScore: 82,
        restoredFromRevisionId: null,
        createdAt: serverTimestamp(),
      };

      await expectAllowed(
        'verified owner creates immutable article revision snapshot',
        setDoc(doc(userA, 'articleRevisions/rev_cand_1'), validRevision)
      );
      await expectDenied(
        'immutable article revision rejects update',
        updateDoc(doc(userA, 'articleRevisions/rev_cand_1'), {
          changeSummary: 'Tampered',
        })
      );
      await expectDenied(
        'cross-tenant userB denied revision creation on userA article',
        setDoc(doc(userB, 'articleRevisions/rev_cand_cross'), {
          ...validRevision,
          ownerId: 'user_b',
          actorUid: 'user_b',
          articleId: 'art_cand_wf_1',
        })
      );

      const validComment = {
        ownerId: 'user_a',
        articleId: 'art_cand_wf_1',
        authorUid: 'user_a',
        authorEmail: 'user_a@example.com',
        kind: 'submit_review',
        body: 'Ready for editorial signoff.',
        resultingStatus: 'Ready for Review',
        createdAt: serverTimestamp(),
      };

      await expectAllowed(
        'verified owner creates editorial comment',
        setDoc(doc(userA, 'editorialComments/cmt_cand_1'), validComment)
      );
      await expectDenied(
        'immutable editorial comment rejects update',
        updateDoc(doc(userA, 'editorialComments/cmt_cand_1'), { body: 'Altered' })
      );

      await expectAllowed('owner deletes comment', deleteDoc(doc(userA, 'editorialComments/cmt_cand_1')));
      await expectAllowed('owner deletes revision', deleteDoc(doc(userA, 'articleRevisions/rev_cand_1')));
      await expectAllowed('owner deletes workflow article', deleteDoc(doc(userA, 'articles/art_cand_wf_1')));
    });

    await runAdvancedRulesIsolationTests({
      testEnv,
      expectAllowed,
      expectDenied,
      runStep,
      stepNumber: '39',
    });

    console.log('\nAll 39 candidate authoritative Firestore security test groups passed.');
  } finally {
    await testEnv.cleanup();
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
