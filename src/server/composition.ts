import { transaction } from './transaction.ts';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { isEnterKey } from '../shared/browser-keys.ts';
import { z } from 'zod';
import {
  appConfirmation,
  ContextLimitError,
  ModelRequestError,
  OutputLimitError,
  type Agent,
  type BrowserStep,
  type RuntimeObservation,
} from '../ports/agent.ts';
import {
  apiKeyConnectionProviders,
  checkEffort,
  modelProviderInfo,
  modelProviderNames,
  modelProviders,
  modelSource,
  canReuseWorkCost,
  repriceUsd,
  type ModelIssue,
  type ModelSelection,
} from '../shared/models.ts';
import type { ProductAnalytics } from '../ports/analytics.ts';
import { createPostHogAnalytics } from '../providers/posthog/analytics.ts';
import type { OnboardingEmailDelivery } from '../ports/onboarding-email.ts';
import { createN8nOnboardingEmail } from '../providers/n8n/onboarding-email.ts';
import {
  analyticsEnabled,
  analyticsEnvironment,
  createAnalytics,
  snapshotAnalytics,
  toolUsed,
  type CaptureAnalytics,
} from './analytics.ts';
import { clearConversationAnalytics } from './conversation-analytics.ts';
import { createTaskClassification } from './task-classification.ts';
import { captureConnectionInventory } from './analytics-connections.ts';
import {
  BrowserActionError,
  type BrowserAction,
  type Computer,
  type Workspace,
} from '../ports/computer.ts';
import { fileBytes } from '../shared/files.ts';
import { localeRegion, timeZoneRegion } from '../shared/date-locale.ts';
import type { ObservationProvider, ObservationSource } from '../ports/proactivity.ts';
import type { IntegrationProvider } from '../ports/integrations.ts';
import { hasWorkspaceFiles, saveIntegrationFiles } from './integration-files.ts';
import { privateEmailResult } from './integration-result.ts';
import { createMailCheck } from './mail-check.ts';
import type { CredentialKeyStore } from '../ports/key-store.ts';
import type { Trash } from '../ports/trash.ts';
import type { DesktopControl } from '../ports/desktop.ts';
import { desktopTrash } from '../providers/trash.ts';
import { desktopControl } from '../providers/desktop.ts';
import type { KeepAwake } from '../ports/keep-awake.ts';
import { desktopKeepAwake } from '../providers/keep-awake.ts';
import type { MemoryCurator } from '../ports/memory-curator.ts';
import type { DecisionModel, ModelReview } from '../ports/decisions.ts';
import { createDecisionModel, createOpenRouterDecisionCatalog } from '../providers/decisions.ts';
import type { SpeechProvider, LocalSpeechControls } from '../ports/speech.ts';
import { createLocalSpeechProvider } from '../providers/local-speech/index.ts';
import type { MessagingTransport } from '../ports/messaging.ts';
import type { ChannelSetupVerifier } from '../ports/channel-settings.ts';
import type { LinkPreviewProvider } from '../ports/link-preview.ts';
import type { FeedbackDelivery } from '../ports/feedback.ts';
import { createFeedbackDelivery } from './feedback-delivery.ts';
import { createN8nTraces } from '../providers/n8n/traces.ts';
import { createOtlpTelemetry } from '../providers/otlp/telemetry.ts';
import type { UsageTelemetry } from '../ports/provider-usage.ts';
import { agentModels, defaultEffort, defaultModel } from '../shared/model-defaults.ts';
import { createChatSdkTransport } from '../providers/chat-sdk/index.ts';
import { createWhatsAppLinkedTransport } from '../providers/chat-sdk/whatsapp.ts';
import { combineMessagingTransports } from '../providers/chat-sdk/combined.ts';
import { createChatSdkSetupVerifier } from '../providers/chat-sdk/settings.ts';
import { createContainerBrowserComputer } from '../providers/container-browser/index.ts';
import { createComposioProvider } from '../providers/composio/integrations.ts';
import { createComposioProxy } from '../providers/composio/proxy.ts';
import {
  createDiscoveredTransport,
  ownerAddress,
  ownerFetch,
  publicHttps,
  safeRemoteFetch,
} from '../providers/discovered/remote.ts';
import { createDiscoveredOAuth } from '../providers/discovered/oauth.ts';
import { createDiscoveredConnections } from './discovered-connections.ts';
import { bundledApps } from './app-catalog.ts';
import { createLocalFiles, isLocalFilesAction } from './local-files.ts';
import { createComputerUse, isComputerAction } from './computer-use.ts';
import { createAppGrantVault } from './vault-app-grants.ts';
import { createDockerWorkspace } from '../providers/docker/index.ts';
import { createEnvironmentKeyStore } from '../providers/environment/key-store.ts';
import { createKeychainKeyStore } from '../providers/keychain/key-store.ts';
import { createFilesystemKeyStore } from '../providers/filesystem/key-store.ts';
import { createOpenAISpeechProvider } from '../providers/openai/speech.ts';
import { createElevenLabsSpeechProvider } from '../providers/elevenlabs/speech.ts';
import {
  createOpenRouterTranscriptionProvider,
  createOpenRouterSpeechProvider,
} from '../providers/openrouter/speech.ts';
import { createPreferencesStore, isQuietTime } from './preferences.ts';
import { registerSpeechSettings } from './speech-settings.ts';
import { createImageAnalysis } from './images.ts';
import { createPiModelBackend } from '../providers/pi/models.ts';
import { createModelService, endpointAddress, modelKeyCredential } from './models.ts';
import { createIntegrationBrowser } from './integration-browser.ts';
import { createIntegrationIdentityCheckpoint } from './integration-identity.ts';
import { createPiAgent } from '../providers/pi/index.ts';
import { createSkillLibrary } from '../providers/pi/skills.ts';
import { createFeedbackActivity, parseFeedbackActivity } from '../shared/feedback-activity.ts';
import { createFeedbackLog } from './feedback-log.ts';
import { createFeedbackRedactor } from './feedback-redaction.ts';
import { withFailureLog, type FailureLogSink } from './failure-log.ts';
import { createPiMemoryCurator } from '../providers/pi/memory-curator.ts';
import { createPublicLinkPreviewProvider } from '../providers/public-web/link-preview.ts';
import { createGoogleFlights } from '../providers/google-flights.ts';
import type { FlightSearch } from '../ports/flights.ts';
import { createAgentRuntime } from '../runtime/index.ts';
import { coreSkills } from '../runtime/prompt.ts';
import { createApp } from './app.ts';
import { traceKey } from './access.ts';
import { createWorkAdmission, createWorkConsumers } from './work-admission.ts';
import { createWritingStyleLearning } from './writing-style.ts';
import { createChatVerification } from './chat-verification.ts';
import { createAgentReactionService } from './agent-reactions.ts';
import { createApprovals, turnOrigin } from './approvals.ts';
import { createCommunication, publicText } from './communication.ts';
import { logFailure } from './failure-log.ts';
import { createTrust } from './trust.ts';
import { untrustedBlock } from '../shared/untrusted.ts';
import { createProactivity } from './proactivity.ts';
import {
  connectionSources,
  createConnectionSources,
  type AppAccount,
  type AppTool,
} from './app-reads.ts';
import { lockProactivity } from './locks.ts';
import { createObservationSources } from './observation-sources.ts';
import { createTaskObservations } from './task-observations.ts';
import type { TrustBasis } from './trust-basis.ts';
import {
  validateInstructionRevision,
  validateScheduledInstructions,
  type InstructionRevision,
} from './owner-instructions.ts';
import { localArtifacts } from './artifacts.ts';
import { memoryFileName, memoryMarkdown } from '../shared/memory-export.ts';
import { createChannels } from './channels.ts';
import { channelConnected, createPhoneOffer } from './phone-offer.ts';
import { createChannelSettings, managedChannelEnvironment } from './channel-settings.ts';
import { createChannelMedia } from './channel-media.ts';
import { createChannelSessionStore } from './channel-session.ts';
import {
  agentId,
  configuration,
  dataRoot,
  desktopMode,
  developmentMode,
  ownerId,
  publicOrigin,
} from './config.ts';
import { createAccountStore } from './account-store.ts';
import { createModelTraces, type ModelTraceGate } from './traces.ts';
import { createTurnTraces } from './turn-traces.ts';
import { runtimeAccount } from './account-profile.ts';
import { createAccountSession } from './account.ts';
import { connectedGmail } from '../shared/onboarding.ts';
import { createPostgresObjectStore } from './object-storage.ts';
import { loadPrivacyNoticeFile, registerPrivacyNotice } from './privacy.ts';
import { createDocumentation } from './documentation.ts';
import { initializeDatabase, pool } from './db.ts';
import { events, refresh } from './events.ts';
import { createIntegrations } from './integrations.ts';
import {
  calendarEventTarget,
  gmailDraftTarget,
  gmailMessageTarget,
  isCalendarEventChange,
} from './action-presentation.ts';
import {
  createErrorRedactor,
  createCommandRedactor,
  createRedactor,
  createTextRedactor,
  environmentSecrets,
} from './redaction.ts';
import { createLedger, limitsInput, spendingLimitReached } from './ledger.ts';
import { createActivityLog } from './activity-log.ts';
import { actionTarget, objectIds, recordedTitle } from './action-presentation.ts';
import { usageFileName, usagePdf } from './usage-report.ts';
import { buildFeedbackReport, type FeedbackReportOptions } from './bug-report.ts';
import { registerFeedback } from './feedback.ts';
import { feedbackContext } from './feedback-context.ts';
import { createPersonalService } from './personal.ts';
import { createOnboardingSuggestions } from './onboarding-suggestions.ts';
import { createOnboardingProfile } from './onboarding-profile.ts';
import { createMemoryLearning, initializeMemoryLearning } from './memory-learning.ts';
import { createProcedureCurator } from './procedure-curator.ts';
import { createScheduleIdeas } from './schedule-ideas.ts';
import { createMemoryService, importMemoryFile } from './memory.ts';
import { createIdentityService } from './identity.ts';
import { createMemoryRecall } from './memory-recall.ts';
import { createLearnedSkills } from './learned-skills.ts';
import { automaticSpeechVoice, createSpeech } from './speech.ts';
import {
  activeThread,
  boss,
  createUserMessageService,
  enqueueTurn,
  initializeThreads,
  insertBugReportDraft,
  lockThread,
  reactToAssistantMessage,
  resumeAfterConnection,
  resumeAfterPayment,
  startThreadWorkers,
  stopSignal,
  stopThreadWorkers,
  sweepExpiredTurns,
  withTurnLock,
  workOrigin,
  type TurnRef,
} from './thread.ts';
import type { VaultActivityReason } from '../shared/contracts.ts';
import { createTriage, getPreferences } from './triage.ts';
import { createTasks } from './tasks.ts';
import { createActivity, createActivityLine } from './activity.ts';
import {
  checkedKeyStore,
  createVault,
  credentialOrigin,
  credentialOrigins,
  sealedDataExists,
} from './vault.ts';
import { createVaultAccess } from './vault-access.ts';
import { createPayments } from './payments.ts';
import { cachedIcons, registerLinkOpened } from './link-previews.ts';
import { appPages } from '../shared/app-links.ts';
export interface ApplicationAdapters {
  analytics?: ProductAnalytics;
  onboardingEmail?: OnboardingEmailDelivery;
  initialize?(): Promise<void>;
  observe?(turnId: string, event: RuntimeObservation): void;
  models?: ReturnType<typeof createModelService>;
  integrationBrowser?: ReturnType<typeof createIntegrationBrowser>;
  agent: Agent;
  computer: Computer;
  workspace: Workspace;
  speech: SpeechProvider;
  localSpeech?: LocalSpeechControls;
  speechInputFormat?: (voice: string | null) => 'wav' | undefined;
  integrations: IntegrationProvider;
  observations?: ObservationProvider[];
  keyStore: CredentialKeyStore;
  trash?: Trash;
  desktop?: DesktopControl;
  keepAwake?: KeepAwake;
  localFilesHome?: string;
  memoryCurator?: MemoryCurator;
  recallCurator?: MemoryCurator;
  classificationCurator?: MemoryCurator;
  imageCurator?: MemoryCurator;
  onboardingCurator?: MemoryCurator;
  decisions?: DecisionModel;
  trustModel?: 'selected' | 'llm' | 'decision';
  trustDecisions?: DecisionModel;
  trustCurator?: MemoryCurator;
  messaging?: MessagingTransport;
  linkPreviews?: LinkPreviewProvider;
  flights?: FlightSearch;
  feedback?: FeedbackDelivery;
  traces?: ModelTraceGate;
  telemetry?: UsageTelemetry;
  messagingSetup?: {
    verifier: ChannelSetupVerifier;
    managed?: ReturnType<typeof managedChannelEnvironment>;
    create(environment: Record<string, string>): MessagingTransport;
  };
  model: {
    provider: string;
    name: string;
    configured: boolean;
    reconnect?: boolean;
    issue?: ModelIssue;
  };
}

export function modelEnvironment(
  env: Record<string, string | undefined>,
): NonNullable<Parameters<typeof createModelService>[0]['bootstrap']> {
  const provider = z.enum(modelProviders).parse(env.LLM_PROVIDER || 'openai');
  const endpoint =
    env.OPENAI_COMPATIBLE_BASE_URL && endpointAddress(env.OPENAI_COMPATIBLE_BASE_URL);
  if (env.OPENAI_COMPATIBLE_BASE_URL && !endpoint)
    throw new Error(
      'OPENAI_COMPATIBLE_BASE_URL must be a plain http or https address, such as http://localhost:11434/v1.',
    );
  return {
    provider,
    model: env.LLM_MODEL || undefined,
    credentials: {
      ...Object.fromEntries(
        apiKeyConnectionProviders.flatMap((id) => {
          const key = env[modelProviderInfo[id].env]?.trim();
          if (!key) return [];
          try {
            return [
              [
                id,
                modelKeyCredential(id, key, {
                  region: id === 'openai' ? env.OPENAI_API_REGION : env.AWS_REGION,
                  url: env.AZURE_OPENAI_ENDPOINT,
                  model: env.AZURE_OPENAI_MODEL,
                  deployment: env.AZURE_OPENAI_DEPLOYMENT,
                  accountId: env.CLOUDFLARE_ACCOUNT_ID,
                  gatewayId: env.CLOUDFLARE_GATEWAY_ID,
                  workspaceId: env.ANTHROPIC_WORKSPACE_ID,
                }),
              ],
            ];
          } catch (error) {
            if (id === 'anthropic')
              throw new Error(
                'ANTHROPIC_WORKSPACE_ID must be a Workspace ID from the Claude Console.',
              );
            throw error;
          }
        }),
      ),
      ...(endpoint && {
        compatible: {
          type: 'endpoint',
          url: endpoint,
          ...(env.OPENAI_COMPATIBLE_API_KEY && { key: env.OPENAI_COMPATIBLE_API_KEY }),
        },
      }),
    },
  };
}

export function createDefaultAdapters(
  env: Record<string, string | undefined> = process.env,
  computer?: { ready(signal?: AbortSignal): Promise<void>; available(): boolean },
): ApplicationAdapters {
  const bootstrap = modelEnvironment(env);
  const { provider } = bootstrap;
  const model = bootstrap.model || agentModels[provider];
  const keyStore = checkedKeyStore(
    pool,
    env.NOD_VAULT_KEY
      ? createEnvironmentKeyStore(env.NOD_VAULT_KEY)
      : desktopMode
        ? createEnvironmentKeyStore()
        : process.platform === 'darwin'
          ? createKeychainKeyStore({ canCreate: async () => !(await sealedDataExists(pool)) })
          : process.platform === 'linux'
            ? createFilesystemKeyStore({
                dataRoot,
                canCreate: async () => !(await sealedDataExists(pool)),
              })
            : createEnvironmentKeyStore(),
  );
  const models = createModelService({
    database: pool,
    ownerId,
    keyStore,
    backend: createPiModelBackend(),
    origin: publicOrigin,
    bootstrap,
    changed: refresh,
  });
  const localSpeech = createLocalSpeechProvider({ cacheDir: join(dataRoot, 'speech') });
  const voicePreferences = createPreferencesStore(pool, ownerId);
  const openAISpeech = createOpenAISpeechProvider({
    connection: () => models.apiCredential('openai'),
    configured: () => models.hasApiKey('openai'),
    speechModel: env.TTS_MODEL,
    transcriptionModel: env.STT_MODEL,
    voice: env.TTS_VOICE,
  });
  const openRouterSpeech = createOpenRouterSpeechProvider({
    apiKey: () => models.apiKey('openrouter'),
    configured: () => models.hasApiKey('openrouter'),
  });
  const elevenLabsSpeech = createElevenLabsSpeechProvider({
    apiKey: () => models.apiKey('elevenlabs'),
    configured: () => models.hasApiKey('elevenlabs'),
  });
  const openRouterTranscription = createOpenRouterTranscriptionProvider({
    apiKey: () => models.apiKey('openrouter'),
    configured: () => models.hasApiKey('openrouter'),
    model:
      env.STT_MODEL && (env.STT_MODEL.includes('/') ? env.STT_MODEL : `openai/${env.STT_MODEL}`),
  });
  const traces = createModelTraces(
    createN8nTraces({
      url: env.NOD_TRACES_URL ?? 'https://internal.users.n8n.cloud/webhook/nod/traces',
      token: env.NOD_TRACES_TOKEN,
    }),
    env.NOD_APP_VERSION,
  );
  const captureOnly = {
    active: () => false,
    record: () => {},
    capturing: () => traces.capturing(),
    capture: (...args: Parameters<typeof traces.capture>) => traces.capture(...args),
  };
  const modelCurator = createPiMemoryCurator({
    get provider() {
      return models.current.provider;
    },
    resolve: () => models.resolve(true),
    configured: () => models.configured,
    traces,
  });
  const selectedCurator = createPiMemoryCurator({
    get provider() {
      return models.current.provider;
    },
    resolve: async () => {
      const access = await models.resolve();
      return {
        ...access,
        effort: checkEffort(access.definition.choice.efforts),
        ...(access.textModel
          ? {
              textModel: {
                ...access.textModel,
                effort: checkEffort(access.textModel.definition.choice.efforts),
              },
            }
          : {}),
      };
    },
    configured: () => models.configured,
    traces,
  });
  const decisions = createDecisionModel({
    reserve: (maximumUsd) => models.reserve(maximumUsd),
    configured: () => {
      if (env.TYPESAFE_API_KEY?.trim()) return true;
      if (!models.configured) return false;
      const { connections, selection } = models.view();
      const connection = connections.find((entry) => entry.id === selection?.connectionId);
      return (
        !connection ||
        (connection.method !== 'subscription' &&
          (connection.provider === 'openai' || connection.provider === 'openrouter'))
      );
    },
    resolve: async () => {
      if (env.TYPESAFE_API_KEY?.trim())
        return { provider: 'typesafe', key: env.TYPESAFE_API_KEY.trim() };
      if (!models.configured) return;
      const access = await models.resolve();
      if (
        access.method === 'subscription' ||
        (access.provider !== 'openai' && access.provider !== 'openrouter')
      )
        return;
      const credential = await access.read();
      if (credential?.type !== 'api_key') throw new Error('The model connection is unavailable.');
      return { provider: access.provider, key: credential.key, region: credential.region };
    },
  });
  const trustModel = z
    .enum(['selected', 'llm', 'decision'])
    .parse(env.NOD_TRUST_MODEL ?? 'selected');
  const decisionCatalog = createOpenRouterDecisionCatalog();
  const trustDecisions = createDecisionModel({
    reserve: (maximumUsd) => models.reserve(maximumUsd),
    configured: () =>
      Boolean(env.TYPESAFE_API_KEY?.trim()) ||
      models.hasApiKey('openrouter') ||
      models.hasApiKey('openai'),
    resolve: async (signal) => {
      if (env.TYPESAFE_API_KEY?.trim())
        return { provider: 'typesafe', key: env.TYPESAFE_API_KEY.trim(), model: 'jev-1.14.0' };
      let routerKey: string | undefined;
      let available: Set<string> | undefined;
      if (models.hasApiKey('openrouter')) {
        routerKey = await models.apiKey('openrouter');
        if (!routerKey) throw new Error('The trust model connection is unavailable.');
        available = await decisionCatalog(routerKey, signal);
        for (const model of ['typesafe/jev-1.14', 'perplexity/pplx-decider-v1.2'])
          if (available.has(model)) return { provider: 'openrouter', key: routerKey, model };
      }
      if (models.hasApiKey('openai')) {
        const credential = await models.apiCredential('openai');
        if (!credential) throw new Error('The trust model connection is unavailable.');
        return { provider: 'openai', key: credential.key, region: credential.region };
      }
      if (routerKey && available?.has('openai/gpt-6-luna-decisions'))
        return { provider: 'openrouter', key: routerKey, model: 'openai/gpt-6-luna-decisions' };
    },
  });
  const integrationBrowser = createIntegrationBrowser(
    desktopMode ? undefined : { origin: publicOrigin },
  );
  const integrationProxy = createComposioProxy({
    dataRoot,
    ownerId,
    keyStore,
    checkpoint: createIntegrationIdentityCheckpoint(pool, ownerId),
    browser: integrationBrowser,
    url: !desktopMode || env.NOD_DESKTOP_USER_DATA ? env.NOD_COMPOSIO_PROXY_URL : undefined,
  });
  const integrations = createComposioProvider({ proxy: integrationProxy });
  return {
    ...(analyticsEnabled(env) ? { analytics: createPostHogAnalytics() } : {}),
    telemetry: createOtlpTelemetry(env.OTEL_EXPORTER_OTLP_ENDPOINT),
    initialize: async () => {
      await models.initialize();
      await integrationProxy.initialize();
    },
    models,
    agent: createPiAgent({
      resolve: (choice) => models.candidates(choice),
      provider,
      model,
      sessionRoot: join(dataRoot, 'sessions'),
      configRoot: join(dataRoot, 'pi'),
      traces,
    }),
    computer: createContainerBrowserComputer({
      dataRoot,
      container: env.BROWSER_CONTAINER,
      ready: computer?.ready,
    }),
    trash: desktopMode ? desktopTrash() : undefined,
    desktop: desktopMode ? desktopControl() : undefined,
    keepAwake: desktopMode ? desktopKeepAwake() : undefined,
    workspace: createDockerWorkspace({
      container: env.WORKSPACE_CONTAINER || 'nod-workspace',
      workspaceRoot: join(dataRoot, 'workspaces'),
      ready: computer?.ready,
      available: computer?.available,
    }),
    localSpeech,
    speechInputFormat: (voice) => {
      const { connections, selection } = models.view();
      const selected = connections
        .find((connection) => connection.id === selection?.connectionId)
        ?.models.find((model) => model.id === selection?.modelId);
      return selected?.audio ||
        voice?.startsWith('local:') ||
        (!openAISpeech.configured &&
          !openRouterTranscription.configured &&
          !elevenLabsSpeech.configured)
        ? 'wav'
        : undefined;
    },
    speech: {
      ...openAISpeech,
      get defaultVoice() {
        return openRouterSpeech.configured
          ? openRouterSpeech.defaultVoice
          : openAISpeech.configured
            ? openAISpeech.defaultVoice
            : elevenLabsSpeech.configured
              ? elevenLabsSpeech.defaultVoice
              : localSpeech.defaultVoice;
      },
      get configured() {
        return (
          openRouterSpeech.configured ||
          openAISpeech.configured ||
          elevenLabsSpeech.configured ||
          localSpeech.configured
        );
      },
      get transcriptionConfigured() {
        return (
          openAISpeech.configured ||
          openRouterTranscription.configured ||
          elevenLabsSpeech.configured ||
          localSpeech.transcriptionConfigured === true
        );
      },
      get voices() {
        return [
          ...(elevenLabsSpeech.configured ? (elevenLabsSpeech.voices ?? []) : []),
          ...(openRouterSpeech.configured ? (openRouterSpeech.voices ?? []) : []),
          ...(openAISpeech.configured ? (openAISpeech.voices ?? []) : []),
          ...(localSpeech.configured ? (localSpeech.voices ?? []) : []),
        ];
      },
      refreshVoices: (signal, force) => elevenLabsSpeech.refreshVoices!(signal, force),
      synthesize: (text, signal, report, options) => {
        const selected = options?.voice?.startsWith('local:')
          ? localSpeech
          : options?.voice?.startsWith('elevenlabs-direct:')
            ? elevenLabsSpeech
            : options?.voice?.startsWith('openai:')
              ? openAISpeech
              : options?.voice
                ? openRouterSpeech
                : openRouterSpeech.configured
                  ? openRouterSpeech
                  : openAISpeech.configured
                    ? openAISpeech
                    : elevenLabsSpeech.configured
                      ? elevenLabsSpeech
                      : localSpeech;
        return selected.synthesize(text, signal, report, options);
      },
      transcribe: async (audio, signal, report) => {
        const voice = (await voicePreferences.get()).speechVoice;
        const local = voice?.startsWith('local:');
        signal?.throwIfAborted();
        return local
          ? localSpeech.transcribe!(audio, signal, report)
          : voice?.startsWith('elevenlabs-direct:')
            ? elevenLabsSpeech.transcribe!(audio, signal, report)
            : openAISpeech.configured
              ? openAISpeech.transcribe!(audio, signal, report)
              : openRouterTranscription.configured
                ? openRouterTranscription.transcribe(audio, signal, report)
                : elevenLabsSpeech.configured
                  ? elevenLabsSpeech.transcribe!(audio, signal, report)
                  : localSpeech.transcribe!(audio, signal, report);
      },
    },
    integrations,
    integrationBrowser,
    keyStore,
    memoryCurator: modelCurator,
    recallCurator: createPiMemoryCurator({
      get provider() {
        return models.current.provider;
      },
      resolve: () => models.candidates(undefined, true),
      configured: () => models.configured,
      traces,
    }),
    trustCurator: createPiMemoryCurator({
      get provider() {
        return models.current.provider;
      },
      resolve: () => models.resolveClassification(true),
      configured: () => models.hasClassificationModel(true),
      traces: captureOnly,
    }),
    classificationCurator: createPiMemoryCurator({
      get provider() {
        return models.current.provider;
      },
      resolve: () => models.resolveClassification(),
      configured: () => models.hasClassificationModel(),
      traces: captureOnly,
    }),
    imageCurator: createPiMemoryCurator({
      get provider() {
        return models.current.provider;
      },
      configured: () => models.hasImageModel(),
      resolve: () => models.resolveImage(),
      traces,
    }),
    onboardingCurator: selectedCurator,
    decisions,
    trustModel,
    trustDecisions,
    messagingSetup: {
      verifier: createChatSdkSetupVerifier(),
      managed: managedChannelEnvironment(env),
      create: (environment) => {
        const configured = { ...env, ...environment };
        const mode =
          environment.WHATSAPP_MODE ??
          (environment.WHATSAPP_ENABLED === 'true' && environment.WHATSAPP_ACCESS_TOKEN
            ? 'cloud'
            : configured.WHATSAPP_MODE);
        if (
          configured.WHATSAPP_ENABLED !== 'true' ||
          configured.WHATSAPP_POLICY_CONFIRMED !== 'true' ||
          !['linked', 'bot', 'self-chat'].includes(mode ?? '')
        )
          return createChatSdkTransport(pool, configured);
        return combineMessagingTransports(
          createChatSdkTransport(pool, { ...configured, WHATSAPP_ENABLED: 'false' }),
          createWhatsAppLinkedTransport({
            allowedNumber: configured.WHATSAPP_ALLOWED_NUMBER || undefined,
            allowedLid: configured.WHATSAPP_ALLOWED_LID || undefined,
            store: createChannelSessionStore({ pool, ownerId, keyStore }),
            onDrop: (drop) =>
              logFailure('channel_message_dropped', null, { provider: 'whatsapp', ...drop }),
          }),
        );
      },
    },
    linkPreviews: createPublicLinkPreviewProvider(),
    flights: createGoogleFlights(),
    onboardingEmail: createN8nOnboardingEmail({
      url:
        env.NOD_ONBOARDING_EMAIL_URL ??
        'https://internal.users.n8n.cloud/webhook/nod/onboarding-updates',
    }),
    feedback: createFeedbackDelivery(env),
    traces,
    get model() {
      return models.current;
    },
  };
}

const devTools = developmentMode && !desktopMode;

function alternativeModel(models: ApplicationAdapters['models']) {
  const view = models?.view();
  const other = view?.connections.find(
    (item) =>
      item.id !== view.selection?.connectionId &&
      item.status === 'connected' &&
      item.models.length > 0,
  );
  const choice =
    other && (defaultModel(other.provider, other.models, other.method) ?? other.models[0]);
  return other && choice && !models?.issue({ connectionId: other.id, modelId: choice.id })
    ? {
        connectionId: other.id,
        modelId: choice.id,
        effort: defaultEffort(choice),
        label: `${modelProviderNames[other.provider]} · ${choice.name}`,
      }
    : undefined;
}

export async function createApplication(
  adapters: ApplicationAdapters,
  options: {
    workers?: boolean;
    channels?: boolean;
    heartbeat?: boolean;
    rateLimit?: boolean;
    starting?: (step: string) => void;
  } = {},
) {
  const diagnostics: {
    log?: Awaited<ReturnType<typeof createFeedbackLog>>;
    failures?: Awaited<ReturnType<typeof createFeedbackLog>>;
    failure: FailureLogSink;
  } = {
    failure: (event, error, context) =>
      diagnostics.failures?.record('failure', { event, error, context }, context),
  };
  try {
    return await withFailureLog(diagnostics.failure, () =>
      initializeApplication(adapters, options, diagnostics),
    );
  } catch (error) {
    await diagnostics.log?.close().catch(() => {});
    await diagnostics.failures?.close().catch(() => {});
    try {
      await adapters.analytics?.shutdown();
    } catch {}
    try {
      await adapters.telemetry?.shutdown();
    } catch {}
    throw error;
  }
}

async function initializeApplication(
  adapters: ApplicationAdapters,
  options: {
    workers?: boolean;
    channels?: boolean;
    heartbeat?: boolean;
    rateLimit?: boolean;
    starting?: (step: string) => void;
  },
  diagnostics: {
    log?: Awaited<ReturnType<typeof createFeedbackLog>>;
    failures?: Awaited<ReturnType<typeof createFeedbackLog>>;
    failure: FailureLogSink;
  },
) {
  let traceKeyFailure: unknown;
  if (adapters.traces) {
    try {
      adapters.traces.configure({
        conversationKey: Buffer.from(await traceKey(dataRoot), 'base64url'),
      });
    } catch (error) {
      traceKeyFailure = error;
    }
  }
  const analytics = await createAnalytics({
    provider: adapters.analytics,
    environment: analyticsEnvironment(process.env),
    dataRoot,
    installationId: process.env.NOD_ANALYTICS_ID,
    appVersion: process.env.NOD_APP_VERSION,
    withTraceContext:
      adapters.traces &&
      ((operation) => {
        const turnId = randomUUID();
        return adapters.traces!.withTurn({ sessionId: turnId, turnId }, operation);
      }),
  });
  let observeConnections: ((only?: 'apps' | 'models') => Promise<void>) | undefined;
  let observeChannels: (() => Promise<void>) | undefined;
  const feedbackActivity = createFeedbackActivity('runtime');
  const captureAnalytics: CaptureAnalytics = (event, delivery) => {
    feedbackActivity.record(event.event, 'properties' in event ? event.properties : undefined);
    const activity = parseFeedbackActivity([
      {
        source: 'runtime',
        ageMs: 0,
        event: event.event,
        properties: 'properties' in event ? event.properties : undefined,
      },
    ])[0];
    if (activity) diagnostics.log?.record('activity', activity);
    analytics.capture(ownerId, event, delivery);
    if (
      event.event === 'connection_changed' &&
      ['connected', 'disconnected'].includes(event.properties.status)
    )
      void observeConnections?.('apps');
    if (
      (event.event === 'model_connection_changed' && event.properties.status !== 'failed') ||
      (event.event === 'settings_updated' && event.properties.section === 'models')
    )
      void observeConnections?.('models');
    if (event.event === 'settings_updated' && event.properties.section === 'channels')
      void observeChannels?.();
  };
  captureAnalytics.snapshot = () => {
    const consent = analytics.consent(ownerId);
    return (event, delivery) => {
      if (
        consent.enabled &&
        !consent.signal.aborted &&
        consent.version === analytics.consent(ownerId).version
      )
        captureAnalytics(event, delivery);
    };
  };
  const analyticsConsent = () => analytics.consent(ownerId);
  const admission = createWorkAdmission();
  const consumers = createWorkConsumers();
  const closing = new AbortController();
  const privacyNotice = await loadPrivacyNoticeFile(process.env.NOD_PRIVACY_NOTICE_FILE);
  await mkdir(dataRoot, { recursive: true, mode: 0o700 });
  options.starting?.('database');
  await initializeDatabase();
  await adapters.initialize?.();
  options.starting?.('threads');
  await initializeThreads();
  const artifacts = localArtifacts;
  async function sweepArtifacts() {
    try {
      const result = await artifacts.sweep();
      if (result.removed || result.orphans || result.failed)
        console.info(JSON.stringify({ event: 'artifact_cleanup', ...result }));
    } catch (error) {
      const code = (error as { code?: unknown })?.code;
      logFailure('artifact_cleanup', {
        name: 'ArtifactCleanupError',
        code: typeof code === 'string' && /^[A-Z0-9_]{1,32}$/.test(code) ? code : 'UNKNOWN',
      });
    }
  }
  await sweepArtifacts();
  const secrets = environmentSecrets(process.env);
  const redactIntegrationFailure = createErrorRedactor(secrets);
  const safeIntegrationFailure = (error: unknown) => {
    const status =
      (error as { statusCode?: unknown; status?: unknown } | null)?.statusCode ??
      (error as { status?: unknown } | null)?.status;
    const code =
      typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599
        ? `HTTP ${status}: `
        : '';
    const upstream = (error as { upstreamStatus?: unknown } | null)?.upstreamStatus;
    const upstreamCode =
      typeof upstream === 'number' &&
      Number.isInteger(upstream) &&
      upstream >= 400 &&
      upstream <= 599 &&
      upstream !== status
        ? `upstream HTTP ${upstream}: `
        : '';
    const message = error instanceof Error ? error.message : String(error);
    return `${code}${upstreamCode}${publicText(redactIntegrationFailure(message)).slice(0, 600)}`;
  };
  adapters.models?.onSecrets((values) => {
    for (const value of values) if (!secrets.includes(value)) secrets.push(value);
  });
  const memoryCurator =
    adapters.memoryCurator ?? createPiMemoryCurator({ provider: adapters.model.provider });
  const ledger = createLedger({
    pool,
    ownerId,
    analytics: captureAnalytics,
    telemetry: adapters.telemetry,
    pricingThresholds: () => adapters.models?.pricingThresholds() ?? [],
  });
  await ledger.initialize();
  adapters.models?.setRequestBudget?.(ledger.reserve);
  const { computer, workspace } = adapters;
  const curator = ledger.curator(memoryCurator);
  const taskClassification = createTaskClassification({
    pool,
    ownerId,
    curator: adapters.classificationCurator && ledger.curator(adapters.classificationCurator),
    analytics: captureAnalytics,
    consent: analyticsConsent,
    secrets,
    signal: closing.signal,
  });
  await taskClassification.initialize();
  const onboardingCurator = adapters.onboardingCurator
    ? ledger.curator(adapters.onboardingCurator)
    : curator;
  void adapters.models?.setSelectionCheck(() =>
    onboardingCurator.curate({
      task: 'check',
      instructions: 'Return only {"ok":true}.',
      input: {},
      automatic: false,
    }),
  );
  const decisions = adapters.decisions && ledger.decisions(adapters.decisions);
  const review: ModelReview = async (instructions, input, signal, question, responseSchema) => {
    if (question) {
      const result = await decisions?.check({ instructions, input, question }, signal);
      if (result !== undefined) return result;
      const values = question.choices.map(({ value }) => value);
      instructions += `\nReply with only JSON with one property, ${JSON.stringify(question.name)}. Its value must be one of: ${values.map((value) => JSON.stringify(value)).join(', ')}.`;
    }
    return onboardingCurator.configured
      ? onboardingCurator.curate({ task: 'review', instructions, input, responseSchema }, signal)
      : undefined;
  };
  const mailCheck = createMailCheck({ curator, decisions });
  const skillLibrary = createSkillLibrary(
    [
      fileURLToPath(new URL('../runtime/skills/', import.meta.url)),
      ...[...bundledApps.values()].flatMap((app) => (app.skills ? [app.skills] : [])),
    ],
    coreSkills,
  );
  const analyzeImages =
    adapters.imageCurator && createImageAnalysis(ledger.curator(adapters.imageCurator));
  const runtime = createAgentRuntime({
    agent: ledger.agent(adapters.agent),
    withExecution: ledger.withExecution,
    prepareMemory: (context, execution, canContinue) =>
      ledger.withExecution(execution, () => memoryRecall.prepare(context, canContinue)),
    analyzeImages:
      analyzeImages &&
      ((images, request, signal, execution) =>
        ledger.withExecution(execution, () => analyzeImages(images, request, signal))),
    skills: skillLibrary,
    documentation: createDocumentation(
      fileURLToPath(new URL('../../docs/src/content/docs/', import.meta.url)),
    ),
    flights: adapters.flights,
    computer,
    workspace,
    redactError: createErrorRedactor(secrets),
    redactCommand: createCommandRedactor(secrets),
    keepWarm: async (threadId) =>
      !(await ledger.reachedLimit()) && (await activeThread(pool, ownerId)).id === threadId,
    observe: (turnId, event) => {
      const { execution, id, type, name } = event;
      diagnostics.log?.record(
        type,
        type === 'tool_start'
          ? { tool: name, input: event.input }
          : {
              tool: name,
              status: event.status,
              output: event.output,
              error: event.error,
              durationMs: event.durationMs,
            },
        {
          turnId,
          sessionId: execution?.sessionId,
          runId: execution?.runId,
          parentRunId: execution?.parentRunId,
          callId: id,
        },
      );
      if (event.type === 'tool_end') captureAnalytics(toolUsed(event));
      adapters.observe?.(turnId, event);
    },
  });
  const speechPreferences = createPreferencesStore(pool, ownerId);
  const speechProvider = ledger.speech(adapters.speech);
  const speech = createSpeech({
    ...speechProvider,
    get configured() {
      return speechProvider.configured;
    },
    get transcriptionConfigured() {
      return speechProvider.transcriptionConfigured;
    },
    get voices() {
      return speechProvider.voices;
    },
    get defaultVoice() {
      return speechProvider.defaultVoice;
    },
    async synthesize(text, signal, report, options) {
      const voice =
        options?.voice ??
        (await speechPreferences.get()).speechVoice ??
        (await automaticSpeechVoice(speechProvider, text, review, signal));
      return speechProvider.synthesize(text, signal, report, voice ? { voice } : undefined);
    },
  });
  const memoryStore = createPostgresObjectStore({ database: pool, ownerId });
  options.starting?.('memory');
  await memoryStore.initialize();
  await importMemoryFile(memoryStore, join(dataRoot, 'objects', 'memory'));
  const memory = createMemoryService({
    pool,
    ownerId,
    store: memoryStore,
    analytics: captureAnalytics,
  });
  const identity = createIdentityService({ pool, agentId });
  await identity.initialize();
  const onboardingProfile = createOnboardingProfile({
    memory,
    profileAnalytics: analytics.personProfileAvailable
      ? {
          enabled: () => analytics.consent(ownerId).enabled,
          version: () => analytics.consent(ownerId).version,
          submit: (profile) => analytics.setOnboardingProfileAnswers(ownerId, profile),
        }
      : undefined,
    updatesEmail:
      analytics.personProfileAvailable && adapters.onboardingEmail?.configured
        ? {
            enabled: () => analytics.consent(ownerId).enabled,
            submit: async (email, profile) => {
              const consent = analytics.consent(ownerId);
              if (!consent.enabled) return false;
              const currentConsent = () => {
                const current = analytics.consent(ownerId);
                return (
                  current.enabled &&
                  !consent.signal.aborted &&
                  current.signal === consent.signal &&
                  current.version === consent.version &&
                  current.revision === consent.revision
                );
              };
              if (profile) {
                const shared = await analytics.setOnboardingProfileProperties(
                  ownerId,
                  profile,
                  consent,
                );
                if (!shared || !currentConsent()) return false;
              }
              const consentAt = new Date().toISOString();
              const saved = await analytics.setUpdatesEmail(ownerId, email, consentAt, consent);
              if (!saved || !currentConsent()) return false;
              return adapters.onboardingEmail!.submit(
                { email, ...(profile ? { profile } : {}) },
                consent.signal,
              );
            },
          }
        : undefined,
  });
  const memoryRecall = createMemoryRecall({
    pool,
    ownerId,
    memory,
    curator: adapters.recallCurator ? ledger.curator(adapters.recallCurator) : curator,
  });
  const writingStyle = createWritingStyleLearning({ memory, curator });
  let channels: Awaited<ReturnType<typeof createChannels>> | undefined;
  const phoneOffer = createPhoneOffer({
    pool,
    ownerId,
    channels: async (client) => channels?.status(client),
    refresh,
  });
  const communication = createCommunication({
    pool,
    ownerId,
    review,
    canDeliverLiteral: (channel, text, literal) =>
      channels?.canDeliverLiteral(channel, text, literal) ?? false,
    preferences: async () =>
      (await memory.load()).entries
        .filter(
          (entry) =>
            entry.area === 'preferences' &&
            entry.origin === 'stated' &&
            (!entry.expires || entry.expires >= new Date().toISOString().slice(0, 10)),
        )
        .map((entry) => entry.text),
  });
  const learning = createMemoryLearning({
    pool,
    ownerId,
    memory,
    curator,
    analytics: captureAnalytics,
  });
  const builtInSkillNames = [...skillLibrary.catalog.map((skill) => skill.name), ...coreSkills];
  const learnedSkills = createLearnedSkills({
    memory,
    curator,
    builtIn: builtInSkillNames,
    redact: createErrorRedactor(secrets),
    analytics: captureAnalytics,
  });
  const procedureCurator = createProcedureCurator({
    pool,
    ownerId,
    memory,
    learnedSkills,
    curator,
    builtIn: builtInSkillNames,
    redact: createErrorRedactor(secrets),
    consumers,
  });
  const turnUsedSkills = new Map<string, Set<string>>();
  let retireScheduleConfirmations:
    | ((client: import('pg').PoolClient, id: string, waitForSend: boolean) => Promise<void>)
    | undefined;
  const personal = createPersonalService({
    analytics: captureAnalytics,
    pool,
    ownerId,
    scheduler: boss,
    enqueueTurn,
    refresh,
    ownerChannel: (client) => channels?.ownerChannel(client) ?? Promise.resolve('web'),
    phoneOffer,
    retireScheduleConfirmations: (client, id, waitForSend) => {
      if (!retireScheduleConfirmations) throw new Error('Approvals are not ready.');
      return retireScheduleConfirmations(client, id, waitForSend);
    },
    memory,
    learnedSkills,
    models: adapters.models,
    localFilesAvailable: Boolean(adapters.trash),
    consumers,
    stopConsumer: (id) => boss.offWork('scheduled-task', { id, wait: true }),
    clearBrowser: (id) => adapters.computer.clear(id),
    taskModels: {
      list: () => tasks.ownModels(),
      title: (id) => tasks.modelTask(id),
      set: (client, id, model) => tasks.setModel(client ?? pool, id, model, 'agent'),
    },
    modelProjection: async (scope, id, model) => {
      const models = adapters.models;
      if (!models) return null;
      const usage = await ledger.workUsage();
      const spent =
        scope === 'schedule'
          ? usage.schedules[id!]
          : scope === 'task'
            ? usage.tasks[id!]
            : usage.lanes[
                scope === 'schedules' ? 'schedule' : scope === 'background' ? 'background' : 'chat'
              ];
      const last30Usd = spent ? spent.agentUsd + spent.otherUsd : 0;
      if (!spent || last30Usd <= 0) return null;
      const origin =
        scope === 'schedules' || scope === 'schedule'
          ? { kind: 'schedule' as const }
          : scope === 'background'
            ? { kind: 'background' as const }
            : scope === 'task'
              ? ((await tasks.workOf(id!)) ?? { kind: 'chat' as const })
              : { kind: 'chat' as const };
      const target = models.priceOf(
        model === 'light'
          ? (models.light() ?? models.view().selection)
          : (model ?? models.workModel(origin).selection),
      );
      if (!target) return null;
      const withChoiceUsd = canReuseWorkCost(spent, target.modelId, target.pricing)
        ? last30Usd
        : repriceUsd(spent, target.pricing, target.audio);
      return { last30Usd, withChoiceUsd };
    },
    sessionCosts: ledger.sessionCosts,
    sessionUsage: ledger.sessionUsage,
    recentTurnUsage: ledger.recentTurnUsage,
    ...(adapters.models
      ? {
          validateModel: (choice: ModelSelection) => adapters.models!.validateChoice(choice),
          workPricing: (own: ModelSelection | null) => adapters.models!.pricing('schedule', own),
          modelPaused: (model: ModelSelection | null) =>
            adapters.models!.paused({ kind: 'schedule', schedule: model }),
        }
      : {}),
    watchable: (connectionIds, client) => integrations.watchable(connectionIds, client),
    watchState: async (connectionIds) => integrations.watchState(connectionIds),
  });
  await personal.initialize({ workers: options.workers });
  const tasks = createTasks({
    pool,
    ownerId,
    analytics: captureAnalytics,
    refresh,
    clearBrowser: (id) => adapters.computer.clear(id),
    evaluateWakeCheck: async (threadId, taskId, check) => {
      if (check.kind === 'file_exists') {
        const taskRoot = resolve(dataRoot, 'workspaces', threadId, 'tasks', taskId);
        const full = resolve(taskRoot, check.target);
        if (!full.startsWith(`${taskRoot}/`) && full !== taskRoot) return { changed: false };
        const realTaskRoot = await realpath(taskRoot).catch(() => taskRoot);
        const info = await lstat(full).catch(() => null);
        if (!info || info.isSymbolicLink() || (!info.isFile() && !info.isDirectory())) {
          return check.baseline === 'absent'
            ? { changed: false, baseline: 'absent' }
            : { changed: false, baseline: 'absent' };
        }
        const realFull = await realpath(full).catch(() => null);
        if (!realFull || (!realFull.startsWith(`${realTaskRoot}/`) && realFull !== realTaskRoot))
          return { changed: false };
        if (check.baseline === 'present') return { changed: false, baseline: 'present' };
        return {
          changed: true,
          baseline: 'present',
          summary: `Workspace path ${check.target} is now present.`,
        };
      }
      const response = await safeRemoteFetch(check.target, {
        method: 'GET',
        headers: { accept: 'text/plain, text/html, application/json;q=0.9, */*;q=0.5' },
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) {
        const fingerprint = `http:${response.status}`;
        if (!check.baseline || check.baseline === fingerprint)
          return { changed: false, baseline: fingerprint };
        return {
          changed: true,
          baseline: fingerprint,
          summary: `URL returned HTTP ${response.status}.`,
        };
      }
      const reader = response.body?.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      const limit = 65_536;
      if (reader) {
        try {
          while (total < limit) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value?.byteLength) {
              const take = Math.min(value.byteLength, limit - total);
              chunks.push(take === value.byteLength ? value : value.subarray(0, take));
              total += take;
            }
          }
        } finally {
          await reader.cancel().catch(() => {});
        }
      }
      const hash = createHash('sha256');
      for (const chunk of chunks) hash.update(chunk);
      const fingerprint = hash.digest('hex');
      if (!check.baseline) return { changed: false, baseline: fingerprint };
      if (fingerprint === check.baseline) return { changed: false, baseline: fingerprint };
      return {
        changed: true,
        baseline: fingerprint,
        summary: `Content at ${check.target} changed.`,
      };
    },
    onTaskDone: (taskId) => {
      if (options.workers !== false) void procedureCurator.enqueue(taskId);
    },
    ...(adapters.models
      ? { validateModel: (choice: ModelSelection) => adapters.models!.validateChoice(choice) }
      : {}),
  });
  await tasks.initialize();
  async function describeModelChoice(input: Record<string, unknown>) {
    const models = adapters.models;
    if (!models) return undefined;
    const view = models.view();
    const scope = String(input.scope ?? 'chat');
    const id = typeof input.id === 'string' ? input.id : undefined;
    const lane = scope === 'schedules' || scope === 'schedule' ? 'schedule' : 'background';
    const choice =
      input.use === 'light'
        ? (view.light ?? view.selection)
        : input.use === 'same'
          ? scope === 'schedule' || scope === 'task'
            ? models.workModel(
                scope === 'task' && id
                  ? ((await tasks.workOf(id)) ?? { kind: 'chat' })
                  : { kind: lane },
              ).selection
            : view.selection
          : { connectionId: String(input.connectionId), modelId: String(input.modelId) };
    const connection = view.connections.find((item) => item.id === choice?.connectionId);

[Showing lines 1-1315 of 3775 (50.0KB limit). Use offset=1316 to continue.]