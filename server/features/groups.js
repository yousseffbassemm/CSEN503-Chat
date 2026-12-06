/**
 * groups.js — group chat management, direct-chat creation and per-conversation settings.
 *
 * Layer: Application. Additional functionality #2: "group chat functionality for multi-user
 * communication". Also hosts CONV_SETTINGS (turning end-to-end encryption on/off, feature #3).
 *
 * Rules
 *  - GROUP_CREATE {name, memberIds}: creator becomes owner and member.
 *  - GROUP_JOIN {conversationId, userIds}: any member may add people.
 *  - GROUP_LEAVE {conversationId, userId?}: leave yourself; only the owner may remove others.
 *    If the owner leaves, ownership passes to the longest-standing member.
 *  - GROUP_UPDATE {conversationId, name}: any member may rename.
 *  - Every change: CONV_UPDATE (full conversation object) to all members' devices, plus a
 *    persisted "system" message so the change also appears in the chat log and in offline
 *    members' sync. Fan-out of normal messages is the router's job (members table).
 */

import { ErrorCode, ProtocolError } from '../../shared/protocol/errors.js';

/**
 * @param {object} svc shared services (store, sessions, auth, metrics)
 * @param {ReturnType<import('../core/router.js').createRouter>} router
 */
export function createGroupHandlers(svc, router) {
  const { store, sessions, auth } = svc;

  const nameOf = (uid) => auth.getUserById(uid)?.username ?? `user${uid}`;

  /** Validate a list of user ids: existing users only, de-duplicated. */
  function existingUsers(ids) {
    const out = [];
    for (const id of new Set(ids)) {
      if (!auth.getUserById(id))
        throw new ProtocolError(ErrorCode.NOT_FOUND, `user ${id} not found`);
      out.push(id);
    }
    return out;
  }

  function requireGroup(conn, conversationId) {
    router.requireMember(conn, conversationId);
    const c = store.getConversation(conversationId);
    if (c.kind !== 'group')
      throw new ProtocolError(ErrorCode.FORBIDDEN, 'not a group conversation');
    return c;
  }

  /**
   * Push the current conversation object to all members. The requesting connection gets the
   * request's frame id back as `requestId` so its UI can open the new/updated chat.
   */
  function pushConversation(conversationId, conn, requestId) {
    const conversation = store.conversationView(conversationId);
    const members = conversation.members.map((m) => m.userId);
    sessions.sendToUsers(members, 'CONV_UPDATE', { conversation }, { except: conn });
    if (conn && members.includes(conn.user.id))
      conn.send('CONV_UPDATE', { conversation, requestId });
    return conversation;
  }

  /** Tell a removed user's devices to drop the conversation. */
  function pushRemoved(conversationId, userId) {
    const conversation = store.conversationView(conversationId);
    sessions.sendToUsers([userId], 'CONV_UPDATE', { conversation, removed: true });
  }

  return {
    GROUP_CREATE(conn, { id, payload: p }) {
      const members = existingUsers(p.memberIds);
      const cid = store.createGroup(p.name.trim() || 'Group', conn.user.id, members);
      pushConversation(cid, conn, id);
      router.systemMessage(cid, `${conn.user.username} created the group "${p.name.trim()}"`);
    },

    GROUP_JOIN(conn, { id, payload: p }) {
      requireGroup(conn, p.conversationId);
      const added = store.addMembers(p.conversationId, existingUsers(p.userIds));
      if (added.length === 0) {
        pushConversation(p.conversationId, conn, id); // idempotent: just confirm current state
        return;
      }
      pushConversation(p.conversationId, conn, id);
      router.systemMessage(
        p.conversationId,
        `${conn.user.username} added ${added.map(nameOf).join(', ')}`,
      );
    },

    GROUP_LEAVE(conn, { id, payload: p }) {
      const c = requireGroup(conn, p.conversationId);
      const target = p.userId ?? conn.user.id;
      const self = target === conn.user.id;
      if (!self && c.owner_id !== conn.user.id) {
        throw new ProtocolError(ErrorCode.FORBIDDEN, 'only the group owner can remove members');
      }
      if (!store.removeMember(p.conversationId, target)) {
        throw new ProtocolError(ErrorCode.NOT_FOUND, 'that user is not a member');
      }
      if (c.owner_id === target) {
        const next = store.memberIds(p.conversationId)[0];
        if (next !== undefined) store.setOwner(p.conversationId, next);
      }
      pushRemoved(p.conversationId, target);
      pushConversation(p.conversationId, self ? null : conn, id);
      router.systemMessage(
        p.conversationId,
        self
          ? `${conn.user.username} left the group`
          : `${conn.user.username} removed ${nameOf(target)}`,
      );
    },

    GROUP_UPDATE(conn, { id, payload: p }) {
      requireGroup(conn, p.conversationId);
      const name = p.name.trim();
      if (!name) throw new ProtocolError(ErrorCode.VALIDATION, 'name must not be blank');
      store.renameConversation(p.conversationId, name);
      pushConversation(p.conversationId, conn, id);
      router.systemMessage(
        p.conversationId,
        `${conn.user.username} renamed the group to "${name}"`,
      );
    },

    /** Open (or create) the 1:1 conversation with another user. */
    DIRECT_OPEN(conn, { id, payload: p }) {
      if (p.peerUserId === conn.user.id)
        throw new ProtocolError(ErrorCode.VALIDATION, 'cannot open a chat with yourself');
      existingUsers([p.peerUserId]);
      const { id: cid } = store.getOrCreateDirect(conn.user.id, p.peerUserId);
      pushConversation(cid, conn, id);
    },

    /** Turn end-to-end encryption on/off for a conversation (all members see the change). */
    CONV_SETTINGS(conn, { id, payload: p }) {
      router.requireMember(conn, p.conversationId);
      const c = store.getConversation(p.conversationId);
      if ((c.encrypted === 1) === p.encrypted) {
        pushConversation(p.conversationId, conn, id);
        return;
      }
      store.setEncrypted(p.conversationId, p.encrypted);
      pushConversation(p.conversationId, conn, id);
      router.systemMessage(
        p.conversationId,
        p.encrypted
          ? `${conn.user.username} turned on end-to-end encryption 🔒 (enter the shared passphrase)`
          : `${conn.user.username} turned off end-to-end encryption`,
      );
    },
  };
}
