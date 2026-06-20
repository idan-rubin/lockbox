/** Injectable clock so time-dependent logic (CVV window, token expiry) is testable. */
export type Clock = () => Date;

export const systemClock: Clock = () => new Date();
