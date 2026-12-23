declare module 'cron-parser' {
  export const CronExpressionParser: {
    parse(
      expression: string,
      options?: { currentDate?: Date; tz?: string },
    ): {
      next(): { toDate(): Date };
    };
  };
}
