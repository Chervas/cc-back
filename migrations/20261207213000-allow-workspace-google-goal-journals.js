'use strict';

module.exports = {
  async up(queryInterface, types) {
    await queryInterface.changeColumn('GoogleAdsGoalPolicyJournals', 'policy_id', {
      type: types.BIGINT.UNSIGNED,
      allowNull: true,
    });
  },
  async down() { throw Error('GOOGLE_GOAL_WORKSPACE_JOURNALS_MUST_BE_RETAINED'); },
};
