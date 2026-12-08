import { Injectable } from '@nestjs/common';
import { UsersService } from '@app/users/users.service';

/**
 * @mechanic reporting
 * @responsibility Turn user data into reports.
 * @hides Which users service calls a report needs.
 * @interface a user id in, a summary out
 * @dependsOn user, report-labels, user-directory
 * @rejected Each controller querying users itself, which spreads the legacy queries.
 */
@Injectable()
export class ReportsService {
  constructor(private readonly usersService: UsersService) {}

  /**
   * The legacy export.
   * @mechanic reporting
   * @mechanic legacy-export
   */
  exportUsers() {
    return this.usersService.findAllLegacy();
  }

  userSummary(id: number) {
    return this.usersService.findOne(id);
  }
}
