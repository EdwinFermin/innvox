export type OperatingCostFrequency = "weekly" | "biweekly" | "monthly" | "custom";

export interface OperatingCost {
  id: string;
  friendly_id: string;
  branch_id: string;
  expense_type_id: string;
  name: string;
  default_amount: number;
  currency: "DOP" | "USD";
  allows_custom_amount: boolean;
  frequency: OperatingCostFrequency;
  custom_interval_days: number | null;
  day_of_month: number | null;
  description: string | null;
  is_active: boolean;
  created_at: string;
  created_by: string | null;
  /** Report figures, computed from the expenses recorded on this cost. */
  last_expense_date: string | null;
  last_expense_amount: number | null;
  month_total: number;
  month_count: number;
}
