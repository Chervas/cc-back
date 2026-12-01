'use strict';

module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.addColumn('ClinicConsentTemplateVersions', 'draft_settings', {
      type: Sequelize.JSON, allowNull: true,
    });
  },

  async down(queryInterface) {
    await queryInterface.removeColumn('ClinicConsentTemplateVersions', 'draft_settings');
  },
};
