/** Public client, auth, form, Next.js and translation generators. */
export type { AuthHelperConfig, AuthTransport } from './auth-generator.js';
// Auth Helpers Generator
export {
  __resetTransportWarningForTests,
  generateAuthErrorMessages,
  generateAuthFunctions,
  generateAuthModule,
  generateAuthTypes,
  generateBearerAuthFunctions,
  generateCsrfUtils,
  generateRouteGuard,
  generateSessionAuthFunctions,
  generateTenantContext,
  generateTokenUtils,
  generateUseAuthHook,
  generateUseCurrentUserHook,
} from './auth-generator.js';
export type {
  ClientAuthTransport,
  ClientGeneratorConfig,
  FlowTriggerInput,
  GeneratedModuleFile,
} from './client-generator.js';
// Client & Hooks Generators
export {
  capabilityClientFnName,
  flowTriggerFnName,
  generateCapabilityTypes,
  generateClientModule,
  generateErrorTypes,
  generateFlowTrigger,
  generateHooksModule,
  generateMutationHook,
  generateQueryHook,
  generateReactHook,
  generateSplitClientFiles,
  generateSplitHooksFiles,
  generateTypedClient,
  supportsQueryCacheTtl,
} from './client-generator.js';
export type {
  FormFieldHint,
  FormFieldType,
  FormHints,
  FormValidation,
} from './form-generator.js';
// Form Generation Hints
export {
  extractFieldHint,
  extractFormHints,
  generateFormHintsCode,
  generateFormHintsModule,
} from './form-generator.js';
export type { GeneratedFile, NextjsTemplateConfig } from './nextjs-template.js';
// Next.js Template Generator
export {
  generateAuthProvider,
  generateBearerLoginPage,
  generateCapabilityPage,
  generateEnvLocal,
  generateErrorBoundary,
  generateGlobalsCss,
  generateHomePage,
  generateLayout,
  generateLoadingComponent,
  generateLoginPage,
  generateNextjsTemplate,
  generatePackageJson,
  generatePlaceholderFiles,
  generatePostcssConfig,
  generateProxy,
  generateSessionLoginPage,
  generateSessionLoginErrorPage,
  generateSignupPage,
  generateTsConfig,
} from './nextjs-template.js';
export type {
  GeneratedTranslationFile,
  TranslationGeneratorOptions,
} from './translation-generator.js';
// Translation Generation
export { generateTranslationModule } from './translation-generator.js';
