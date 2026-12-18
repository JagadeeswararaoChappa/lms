// In-memory sample data. This will be replaced by MySQL in a later stage.

export type LeaveBalance = {
  casualLeave: number
  sickLeave: number
  privilegeLeave: number
}

export const leaveBalances: Record<string, LeaveBalance> = {
  EMP001: { casualLeave: 12, sickLeave: 5, privilegeLeave: 15 },
  EMP002: { casualLeave: 8, sickLeave: 4, privilegeLeave: 10 },
}
