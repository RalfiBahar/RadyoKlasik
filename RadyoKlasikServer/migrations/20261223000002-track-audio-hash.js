"use strict";

// Existing catalogues can contain duplicates. Index them without merging or
// deleting any rows, so playlists and historical reporting stay intact.
module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      await queryInterface.addColumn("Tracks", "audioHash", {
        type: Sequelize.STRING(64), allowNull: true,
      }, { transaction });
      await queryInterface.addIndex("Tracks", ["audioHash"], { transaction });
    });
  },
  async down(queryInterface) {
    await queryInterface.removeColumn("Tracks", "audioHash");
  },
};
