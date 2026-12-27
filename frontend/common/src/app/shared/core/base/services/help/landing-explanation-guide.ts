import { InjectionToken } from '@platform/runtime';
import type { ExplanationGuideService } from './explanation-guide.service';

// Public landing content must never fall back to the signed-in guide.
export const LANDING_EXPLANATION_GUIDE = new InjectionToken<ExplanationGuideService>('Landing explanation guide');
