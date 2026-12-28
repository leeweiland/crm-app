// What a buyer reads when PayPal declines the card (all low-ticket checkouts).
// The code is PayPal's processor_response.response_code on the capture.
const MESSAGES = {
  5120: "Your card was declined for insufficient funds. You were not charged. Please try another card or PayPal.",
  5400: "Your card was declined because it's expired. You were not charged. Please try another card or PayPal.",
  "00N7": "Your card was declined because the security code (CVC) didn't match. You were not charged. Please check the code, or try another card or PayPal.",
};
export const CARD_DECLINED = "Your card was declined. You were not charged. Please try another card or PayPal.";
export function declineMessage(capture) {
  return MESSAGES[String(capture?.processor_response?.response_code || "")] || CARD_DECLINED;
}
