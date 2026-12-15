export function buildOwnerOnlyCommandRequests(ownerId, userCommands, ownerOnlyCommands = [], ownerGroupChatId = "") {
    const privateChatId = Number(ownerId);
    if (!Number.isSafeInteger(privateChatId) || privateChatId <= 0) {
        throw new TypeError("ownerId must be a positive Telegram user ID");
    }
    const publicCommands = Array.isArray(userCommands) ? userCommands : [];
    const ownerCommands = [...publicCommands, ...(Array.isArray(ownerOnlyCommands) ? ownerOnlyCommands : [])];
    const requests = [
        { commands: publicCommands, scope: { type: "default" } },
        { commands: publicCommands, scope: { type: "all_private_chats" } },
        { commands: publicCommands, scope: { type: "all_group_chats" } },
        { commands: ownerCommands, scope: { type: "chat", chat_id: privateChatId } },
    ];
    const rawGroupId = String(ownerGroupChatId ?? "").trim();
    if (rawGroupId) {
        const numericGroupId = Number(rawGroupId);
        const groupChatId = Number.isSafeInteger(numericGroupId) && numericGroupId !== 0
            ? numericGroupId
            : /^@[A-Za-z0-9_]{5,}$/.test(rawGroupId) ? rawGroupId : null;
        if (groupChatId !== null) {
            requests.push({
                commands: ownerCommands,
                scope: { type: "chat_member", chat_id: groupChatId, user_id: privateChatId },
            });
        }
    }
    return requests;
}
