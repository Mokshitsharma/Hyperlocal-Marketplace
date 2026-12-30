import { config } from '../config.js';
import { FleetDispatchService } from './dispatch/fleet.js';
import { SimulatedDispatchService } from './dispatch/simulated.js';
import { RiderAppDispatchService } from './dispatch/riders.js';
import type { DispatchEvents, DispatchService } from './dispatch/types.js';
import { DemoOtpService, SmsOtpService, type OtpService } from './otp.js';
import { DemoPaymentGateway, RazorpayGateway, type PaymentGateway } from './payments.js';

/**
 * Picks the real or demo implementation of each integration from the flags:
 *   DISPATCH_MODE=riders → dispatch (RiderAppDispatchService: our own riders with the rider app)
 *   DEMO_MODE          → dispatch  (SimulatedDispatchService | FleetDispatchService)
 *   PAYMENTS_DEMO_MODE → payments  (DemoPaymentGateway | RazorpayGateway)
 *   AUTH_DEMO_MODE     → otp       (DemoOtpService | SmsOtpService via MSG91)
 * Tests replace any of them with configureServices().
 */
interface Services {
  dispatch: DispatchService;
  payments: PaymentGateway;
  otp: OtpService;
}

let current: Services | null = null;

export function initServices(events: DispatchEvents, overrides: Partial<Services> = {}) {
  current = {
    dispatch: overrides.dispatch ?? (config.riderApp ? new RiderAppDispatchService() : config.demoMode ? new SimulatedDispatchService(events) : new FleetDispatchService()),
    payments: overrides.payments ?? (config.paymentsDemoMode ? new DemoPaymentGateway() : new RazorpayGateway()),
    otp: overrides.otp ?? (config.authDemoMode ? new DemoOtpService() : new SmsOtpService()),
  };
  return current;
}

export function services(): Services {
  if (!current) throw new Error('initServices() has not run');
  return current;
}
