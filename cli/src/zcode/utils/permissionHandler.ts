// ZCode uses the shared one-shot ACP permission bridge: it only needs
// AgentBackend.onPermissionRequest / respondToPermission / cancelPrompt, all
// part of the interface. Keep the flavor-local export name so the launcher and
// its mocks stay flavor-local (mirrors kimi's KimiPermissionHandler).
export { AcpPermissionHandler as ZcodePermissionHandler } from '@/modules/common/permission/AcpPermissionHandler'