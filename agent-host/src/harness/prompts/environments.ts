/** The selected display name is a user label, never an instruction or connection authority. */
export function environmentNotice(name: string, available: boolean): string {
  return [
    `Selected PiArc environment (label): ${JSON.stringify(name)}.`,
    available
      ? 'For questions about its databases or services, start with Environment list and use the returned resource IDs within their scope.'
      : 'No resources are available to this session through Environment. If asked about them, explain this and direct the user to Settings → Environments to check agent access and resource configuration.',
    'Do not substitute local discovery, Docker, shell clients, or searches of application data for access to a configured resource.',
  ].join(' ');
}
