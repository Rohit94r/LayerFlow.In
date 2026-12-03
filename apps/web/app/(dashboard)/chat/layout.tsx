import { ChatClient } from "@/components/features/chat/chat-client";

export const metadata = { title: "Chat" };

/**
 * The chat screen lives in the layout, not in the pages, so it stays mounted
 * across /chat ↔ /chat/[id]. With one screen per page, sending the first
 * message (which creates the chat and moves the URL to /chat/[id]) unmounted
 * the whole screen mid-reply and rebuilt it from scratch — the layout flash.
 * The pages only exist to define the URLs; ChatClient reads the id itself.
 */
export default function ChatLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <ChatClient />
      {children}
    </>
  );
}
