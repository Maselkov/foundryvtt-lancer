import type { LancerActor } from "../actor/lancer-actor";
import { LANCER } from "../config";

const lp = LANCER.log_prefix;

/** What a user who doesn't own a card's target sends the active GM to act on it for them. */
export interface CardRequest {
  tokenUuid: string;
  messageId: string | null;
  userId: string;
}

/** The chat message a card button sits in, if any. */
export function cardMessageId(element: HTMLElement): string | null {
  return (element.closest("[data-message-id]") as HTMLElement | null)?.dataset.messageId ?? null;
}

/**
 * For the active GM: whether a user may act on a target through a card. The card must be theirs
 * (they posted it or own its speaker), and offer `flowType` buttons for that target.
 */
export function cardRequestAllowed(request: CardRequest, flowType: string): boolean {
  const user = game.users?.get(request.userId);
  const message = request.messageId ? game.messages?.get(request.messageId) : null;
  if (!user || !message) return false;
  const speaker = ChatMessage.getSpeakerActor(message.speaker) as LancerActor | null;
  const theirs = (message as any).author?.id === user.id || !!speaker?.testUserPermission(user, "OWNER");
  // Only what the card offers to this target
  const content = message.content ?? "";
  const offered = content.includes(request.tokenUuid) && content.includes(`data-flow-type="${flowType}"`);
  if (!theirs || !offered) {
    console.warn(`${lp} ${user.name} can't use that card's ${flowType} on ${request.tokenUuid}`);
    return false;
  }
  return true;
}
