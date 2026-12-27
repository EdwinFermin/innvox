export const PERMISSIONS = {
  usersManage: "users.manage",
  branchesManage: "branches.manage",
  settingsManage: "settings.manage",
  treasuryView: "treasury.view",
  /** See the petty cash of your own branches and its movements. */
  cashboxView: "cashbox.view",
  /** Transfer out of a petty cash of your own branches. */
  cashboxTransfer: "cashbox.transfer",
  dataDelete: "data.delete",
  clientsCreate: "clients.create",
  loyaltyAccess: "loyalty.access",
} as const;

export type Permission = (typeof PERMISSIONS)[keyof typeof PERMISSIONS];
