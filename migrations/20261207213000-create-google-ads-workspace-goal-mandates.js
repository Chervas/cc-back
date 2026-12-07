'use strict';

module.exports = {
  async up(queryInterface, types) {
    await queryInterface.createTable('GoogleAdsWorkspaceGoalMandates', {
      id: { type: types.BIGINT.UNSIGNED, primaryKey: true, autoIncrement: true, allowNull: false },
      request_id: { type: types.CHAR(36), allowNull: false },
      customer_id: { type: types.CHAR(10), allowNull: false },
      authorization: { type: types.JSON, allowNull: false },
      created_at: { type: types.DATE(3), allowNull: false },
    }, { engine: 'InnoDB', charset: 'utf8mb4', collate: 'utf8mb4_0900_ai_ci' });
    await queryInterface.addIndex('GoogleAdsWorkspaceGoalMandates', ['customer_id', 'request_id'], {
      unique: true, name: 'uq_google_workspace_goal_confirmation',
    });
    await queryInterface.addColumn('GoogleAdsGoalPolicyJournals', 'authority_type', {
      type: types.STRING(16), allowNull: false, defaultValue: 'optimization',
    });
  },
  async down() { throw Error('GOOGLE_GOAL_WORKSPACE_JOURNALS_MUST_BE_RETAINED'); },
};
